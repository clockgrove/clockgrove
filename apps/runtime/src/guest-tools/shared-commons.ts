import type { JsonSchemaType } from "@modelcontextprotocol/server";
import type { GuestCommonsAction } from "./family.js";
import { guestFamilies, inOrder } from "./listed-families.js";
import { refuse } from "./play.js";
import { definePlayedAct, sharedRun } from "./played-acts.js";
import { type Fields, kind, message, text, ticket } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

const families = inOrder(
  guestFamilies.flatMap(({ id, commons }) => (commons ? [[id, commons] as const] : [])),
).map(([, commons]) => commons);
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
  run: async ({ scopeOf, perform }, args) => {
    const { token, kind, ...given } = args;
    const taken = actions.get(kind!);
    if (!taken) throw refuse("Unknown act.");
    for (const field of Object.keys(given))
      if (!Object.hasOwn(taken.properties, field)) throw refuse(`${kind} does not take ${field}.`);
    for (const field of taken.fields)
      if (given[field] === undefined) throw refuse(`${kind} needs ${field}.`);
    const { confirm, ...fields } = given;
    const result: Fields = await perform(token!, await scopeOf(token!), "commons", {
      action: { kind, ...fields },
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
