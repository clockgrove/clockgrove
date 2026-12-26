import type { JsonSchemaType } from "@modelcontextprotocol/server";
import type { GuestCommonsAction } from "./family.js";
import { guestFamilies, inOrder } from "./listed-families.js";
import { definePlayedAct, sharedRun } from "./played-acts.js";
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

type Args = Record<string, unknown> & { token?: string; kind?: string; ticket?: string };

/** What all these acts are for, as one sentence. */
export const COMMONS = `Change the town's commons:${families.map(({ description }) => description).join("")}.`;

defineSharedTool<Args>({
  name: "shared_commons",
  commands: ["visitor.commons"],
  description: `${COMMONS}${after}`,
  properties: {
    token: text,
    kind: kind(...actions.keys()),
    ...Object.fromEntries(fields.map((field) => [field, schemas.get(field)!])),
    ticket,
  },
  optional: [...fields, "ticket"],
  run: async ({ scopeOf, perform }, args) => {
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
      if (args[field] !== undefined) action[field] = args[field];
    // A name or description refused for personal details is sent again with its ticket, apart from
    // the action (docs/protocols/personal-details.md).
    const result: Fields = await perform(
      token,
      await scopeOf(token),
      "commons",
      { action },
      undefined,
      args.ticket,
    );
    const outcome = message(result.outcome);
    return outcome?.status === "committed"
      ? { ...result, outcome: { ...outcome, text: outcome.text ?? "Done." } }
      : result;
  },
});

for (const [act, { fields, optional = [], played }] of actions)
  definePlayedAct(played?.kind ?? act, {
    ...(played && { description: played.description }),
    properties: {
      ...Object.fromEntries([...fields, ...optional].map((field) => [field, schemas.get(field)!])),
      ticket,
    },
    optional: [...optional, "ticket"],
    run: (shared, args, context) =>
      sharedRun("shared_commons")(shared, { ...args, kind: act }, context),
  });
