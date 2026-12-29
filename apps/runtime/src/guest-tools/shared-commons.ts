import type { JsonSchemaType } from "@modelcontextprotocol/server";
import { assistsOff } from "../player-assists.js";
import type { GuestCommonsAction } from "./family.js";
import { guestFamilies, inOrder } from "./listed-families.js";
import { definePlayedAct, sharedRun } from "./played-acts.js";
import { requestReplies } from "./request-reply.js";
import { type Fields, kind, message, text, ticket } from "./schema.js";
import { after, defineSharedTool, SharedRefusal } from "./shared-play.js";

const families = inOrder(
  guestFamilies.flatMap(({ id, commons }) => (commons ? [[id, commons] as const] : [])),
).map(([, commons]) => commons);
const actions = new Map<string, GuestCommonsAction>();
const schemas = new Map<string, JsonSchemaType>();
for (const family of families)
  for (const [name, action] of Object.entries(family.actions)) {
    if (actions.has(name)) throw new Error(`Two guest families give ${name}`);
    actions.set(name, action);
    for (const field of [...action.fields, ...(action.optional ?? [])]) {
      const schema = family.schemas?.[field] ?? text;
      if (JSON.stringify(schemas.get(field) ?? schema) !== JSON.stringify(schema))
        throw new Error(`Two guest families take a different ${field}`);
      schemas.set(field, schema);
    }
  }

const needed = [...actions.values()].flatMap(({ fields }) => fields);
const optional = [...actions.values()].flatMap(({ optional = [] }) => optional);
const fields = [...new Set([...needed, ...optional])];

type Args = Record<string, unknown> & { token?: string; kind?: string };

/** What the acts of these families are for, as one sentence. */
const toldOf = (told: typeof families) =>
  `Change the town's commons:${told.map(({ description }) => description).join("")}.`;
/** The families whose acts `play_act` takes. */
const played = families.filter(({ playTool }) => playTool === undefined);
export const COMMONS = toldOf(played);

defineSharedTool<Args>({
  name: "shared_commons",
  commands: ["visitor.commons"],
  description: `${toldOf(families)}${after}`,
  properties: {
    token: text,
    kind: kind(...actions.keys()),
    ...Object.fromEntries(fields.map((field) => [field, schemas.get(field)!])),
    ticket,
  },
  optional: [...fields, "ticket"],
  run: async ({ scopeOf, perform, lookAt, observe }, args) => {
    const token = args.token!;
    const action: Fields = { kind: args.kind };
    const taken = actions.get(args.kind!);
    for (const field of taken?.fields ?? []) {
      if (args[field] === undefined)
        throw new SharedRefusal({
          ok: false,
          status: 422,
          error: "invalid_tool_input",
          reason: `${args.kind} needs ${field}.`,
        });
      action[field] = args[field];
    }
    for (const field of taken?.optional ?? [])
      if (field !== "confirm" && args[field] !== undefined) action[field] = args[field];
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
        ...(args.confirm !== undefined && { confirmCommandId: args.confirm }),
      });
    }
    const result: Fields = await perform(token, scope, "commons", {
      action,
      ...(args.confirm !== undefined && { confirmCommandId: args.confirm }),
    });
    const outcome = message(result.outcome);
    return outcome?.status === "committed"
      ? { ...result, outcome: { ...outcome, text: outcome.text ?? "Done." } }
      : result;
  },
});

for (const [act, { fields, optional = [], played: as }] of played.flatMap(({ actions }) =>
  Object.entries(actions),
))
  definePlayedAct(as?.kind ?? act, {
    ...(as && { description: as.description }),
    properties: {
      ...Object.fromEntries([...fields, ...optional].map((field) => [field, schemas.get(field)!])),
    },
    optional,
    run: (shared, args, context) =>
      sharedRun("shared_commons")(shared, { ...args, kind: act }, context),
  });
