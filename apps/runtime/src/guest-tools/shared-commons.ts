import type { JsonSchemaType } from "@modelcontextprotocol/server";
import { assistsOff } from "../player-assists.js";
import type { GuestCommonsAction } from "./family.js";
import { guestFamilies, inOrder } from "./listed-families.js";
import { refuse } from "./play.js";
import { definePlayedAct, sharedRun } from "./played-acts.js";
import { requestReplies } from "./request-reply.js";
import { FILE_WORDS, type Fields, kind, message, text, ticket } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

const families = inOrder(
  guestFamilies.flatMap(({ id, commons }) => (commons ? [[id, commons] as const] : [])),
).map(([id, commons]) => ({ id, ...commons }));
const actions = new Map<
  string,
  GuestCommonsAction & { properties: Record<string, JsonSchemaType> }
>();
const schemas = new Map<string, JsonSchemaType>();
for (const family of families)
  for (const [name, action] of Object.entries(family.actions)) {
    if (actions.has(name)) throw new Error(`Two guest families give ${name}`);
    const properties: Record<string, JsonSchemaType> = {};
    for (const field of [...action.fields, ...(action.optional ?? [])]) {
      const schema = family.schemas?.[field] ?? text;
      if (JSON.stringify(schemas.get(field) ?? schema) !== JSON.stringify(schema))
        throw new Error(`Two guest families take a different ${field}`);
      schemas.set(field, schema);
      properties[field] = schema;
    }
    actions.set(name, { ...action, properties });
  }

const needed = [...actions.values()].flatMap(({ fields }) => fields);
const optional = [...actions.values()].flatMap(({ optional = [] }) => optional);
const fields = [...new Set([...needed, ...optional])];

type Args = Record<string, unknown> & { token?: string; kind?: string };

/** What the acts of these families are for, as one sentence. */
const toldOf = (told: typeof families) =>
  `Change the world's commons:${told.map(({ description }) => description).join("")}.`;
/** The families whose acts `play_act` takes. */
const played = families.filter(({ playTool }) => playTool === undefined);
export const COMMONS = toldOf(played);

export function listedHelp(features: ReadonlySet<string>) {
  return kind(...["lift", "leg-up", "steady", "hold-open"].filter((name) => features.has(name)));
}

function listed(features: ReadonlySet<string>, source: typeof families) {
  const names = new Set<string>();
  const parts = [];
  for (const family of source) {
    const all = Object.keys(family.actions);
    const supported =
      family.id === "commons" || family.id === "lifting"
        ? all.filter((name) => features.has(name))
        : features.has(family.id)
          ? all
          : [];
    if (!supported.length) continue;
    for (const name of supported) names.add(name);
    parts.push(supported.length === all.length ? family.description : " " + supported.join(", "));
  }
  const words = parts.join("").replace(/^[,;] (?:or )?/u, " ");
  return { names, description: words ? `Change the world's commons:${words}.` : "" };
}

const playedKinds = new Map(
  played.flatMap(({ actions }) =>
    Object.entries(actions).map(([name, { played }]) => [played?.kind ?? name, name] as const),
  ),
);
export function listedPlay(features: ReadonlySet<string>) {
  const { names, description } = listed(features, played);
  return {
    description,
    allows(name: string) {
      // These shared actions register directly in player-acts.
      if (name === "game-account" || name === "game-writing" || name === "amount-clash")
        return features.has(name);
      const shared = playedKinds.get(name);
      return shared === undefined || names.has(shared);
    },
  };
}

defineSharedTool<Args>({
  name: "shared_commons",
  destructive: true,
  commands: ["visitor.commons"],
  description: `${toldOf(families)}${after}${FILE_WORDS}`,
  properties: {
    token: text,
    kind: kind(...actions.keys()),
    ...Object.fromEntries(fields.map((field) => [field, schemas.get(field)!])),
    ticket,
  },
  optional: [...fields, "ticket"],
  discover(features, description, properties) {
    const scoped = listed(features, families);
    if (!scoped.names.size) return;
    const used = new Set(
      [...scoped.names].flatMap((name) => Object.keys(actions.get(name)!.properties)),
    );
    return {
      description: description.replace(toldOf(families), () => scoped.description),
      properties: Object.fromEntries(
        Object.entries(properties)
          .filter(([field]) => !schemas.has(field) || used.has(field))
          .map(([field, schema]) => {
            if (field === "help") return [field, listedHelp(features)];
            return [field, field === "kind" ? kind(...scoped.names) : schema];
          }),
      ),
    };
  },
  run: async ({ scopeOf, perform, lookAt, observe }, args) => {
    const { token: player, kind, ...given } = args;
    const taken = actions.get(kind!);
    if (!taken) throw refuse("Unknown act.");
    for (const field of Object.keys(given))
      if (!Object.hasOwn(taken.properties, field)) throw refuse(`${kind} does not take ${field}.`);
    for (const field of taken.fields)
      if (given[field] === undefined) throw refuse(`${kind} needs ${field}.`);
    const { confirm, ...fields } = given;
    const token = player!;
    const action: Fields = { kind, ...fields };
    const scope = await scopeOf(token);
    if (action.kind === "game-hint") {
      const { assists } = await observe(
        "/v1/runtime/visitors/context",
        token,
        scope,
        { revision: false },
        { assists: "read" },
      );
      if (!assists) return { outcome: { status: "refused", ...assistsOff } };
    }
    if (
      (action.kind === "accept" || action.kind === "decline") &&
      (!action.personId ||
        !action.help ||
        !(action.help === "lift" ? action.objectId : action.exit))
    ) {
      const look = await lookAt(token, scope);
      const matches = requestReplies(look, action);
      if (matches.length !== 1)
        return {
          outcome: {
            status: "refused",
            code: "request-unclear",
            reason: "Choose one request from lifts, wayHelp, gifts or holdsFor in your look.",
          },
        };
      const match = matches[0]!;
      if (match.command === "mobility")
        return perform(token, scope, "mobility", { action: match.action });
      return perform(token, scope, "commons", {
        action: match.action,
        ...(confirm !== undefined && { confirmCommandId: confirm }),
      });
    }
    const result: Fields = await perform(token, scope, "commons", {
      action,
      ...(confirm !== undefined && { confirmCommandId: confirm }),
    });
    const outcome = message(result.outcome);
    return outcome?.status === "committed"
      ? { ...result, outcome: { ...outcome, text: outcome.text ?? "Done." } }
      : result;
  },
});

for (const [act, { optional = [], played: as }] of played.flatMap(({ actions }) =>
  Object.entries(actions),
))
  definePlayedAct(as?.kind ?? act, {
    ...(as && { description: as.description }),
    properties: actions.get(act)!.properties,
    optional,
    run: (shared, args, context) =>
      sharedRun("shared_commons")(shared, { ...args, kind: act }, context),
  });
