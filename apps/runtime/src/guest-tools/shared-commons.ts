import type { JsonSchemaType } from "@modelcontextprotocol/server";
import { type Fields, kind, message, text, ticket } from "./schema.js";
import { after, defineSharedTool, SharedRefusal } from "./shared-play.js";

/** The fields each commons action takes, as the kernel's `CommonsAction` names them; `admit` is optional. */
const ACTIONS: Record<string, readonly string[]> = {
  claim: [],
  keep: [],
  release: ["spaceId"],
  build: ["exit", "returnExit", "name", "description"],
  describe: ["spaceId", "name", "description"],
  share: ["spaceId", "personaId"],
  access: ["spaceId", "entry"],
  make: ["recipeId"],
  name: ["objectId", "name", "description"],
  propose: ["settingId", "optionId"],
  vote: ["proposalId", "choice"],
  "plot-claim": ["plotId"],
  "plot-release": ["plotId"],
  "plot-allow": ["plotId", "personaId", "uses"],
  "plot-water": ["plotId", "quantity"],
  "plot-harvest": ["plotId", "quantity"],
  "plot-clear": ["plotId"],
  "plot-plant": ["plotId"],
  "plot-fill": ["plotId", "sourceObjectId"],
  "trade-offer": ["to", "give", "giveQuantity", "want", "wantQuantity"],
  "trade-accept": ["tradeId"],
  "trade-decline": ["tradeId"],
  "trade-withdraw": ["tradeId"],
};

const fields = [...new Set(Object.values(ACTIONS).flat())];

type Args = Record<string, unknown> & { token?: string; kind?: string; ticket?: string };

function schemaOf(field: string): JsonSchemaType {
  if (field === "entry") return kind("open", "invited");
  if (field === "choice") return kind("yes", "no");
  if (field === "uses") return { type: "array", items: kind("clear", "harvest", "plant", "water") };
  if (field === "quantity" || field.endsWith("Quantity")) return { type: "integer", minimum: 1 };
  if (field === "give" || field === "want") return kind("food", "water");
  return text;
}

defineSharedTool<Args>({
  name: "shared_commons",
  commands: ["visitor.commons"],
  description: `Change the town's commons: claim a plot or a room no one owns, tend the claim you stand in (\`keep\`), give one up (\`release\`), build rooms on its lots from a space you own, describe them and set who may enter, make things from the town's materials by recipe and name them, propose and vote on settings such as the market's hours, or farm an open plot (\`shared_plot\` lists their ids while you hold none): claim it, give it up (\`plot-release\`), water it from its can, harvest into its basket (which also yields seed), clear it once its crop is spent, plant it again from its seed, fill its can from a well or barrel (\`sourceObjectId\`, listed by \`shared_plot\`), and allow a neighbour (\`personaId\`) to clear, harvest, plant or water it; or trade your plot's water and food: offer a grower or a neighbour holding a plot (\`to\`) some \`give\` for some \`want\`, and accept, decline or withdraw an offer (\`tradeId\`, listed by \`shared_plot\`).${after}`,
  properties: {
    token: text,
    kind: kind(...Object.keys(ACTIONS)),
    ...Object.fromEntries(
      fields.map((field): [string, JsonSchemaType] => [field, schemaOf(field)]),
    ),
    admit: { type: "array", items: text },
    ticket,
  },
  optional: [...fields, "admit", "ticket"],
  run: async ({ scopeOf, perform }, args) => {
    const token = args.token!;
    const action: Fields = { kind: args.kind };
    for (const field of ACTIONS[args.kind!] ?? []) {
      if (args[field] === undefined)
        throw new SharedRefusal({
          ok: false,
          status: 422,
          error: "invalid_tool_input",
          reason: `${args.kind} needs ${field}.`,
        });
      action[field] = args[field];
    }
    if (args.kind === "access" && args.admit !== undefined) action.admit = args.admit;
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
      ? { ...result, outcome: { ...outcome, text: "Done." } }
      : result;
  },
});
