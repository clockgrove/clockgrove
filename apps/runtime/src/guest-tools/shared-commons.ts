import type { JsonSchemaType } from "@modelcontextprotocol/server";
import { guestFamilies, inOrder, namedParts } from "./listed-families.js";
import { type Fields, kind, message, text, ticket } from "./schema.js";
import { after, defineSharedTool, SharedRefusal } from "./shared-play.js";

const actions = new Map(inOrder(namedParts((family) => family.commons?.actions)));
const schemas = namedParts<JsonSchemaType>((family) => family.commons?.schemas);
const descriptions = inOrder(
  guestFamilies.flatMap(({ id, commons }) => (commons ? [[id, commons.description] as const] : [])),
);

const needed = [...actions.values()].flatMap(({ fields }) => fields);
const optional = [...actions.values()].flatMap(({ optional = [] }) => optional);
const fields = [...new Set([...needed, ...optional])];

type Args = Record<string, unknown> & { token?: string; kind?: string; ticket?: string };

defineSharedTool<Args>({
  name: "shared_commons",
  commands: ["visitor.commons"],
  description: `Change the town's commons:${descriptions.map(([, { text }]) => text).join("")}.${after}`,
  properties: {
    token: text,
    kind: kind(...actions.keys()),
    ...Object.fromEntries(
      fields.map((field): [string, JsonSchemaType] => [field, schemas.get(field) ?? text]),
    ),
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
