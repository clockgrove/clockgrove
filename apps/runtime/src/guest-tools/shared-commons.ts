import type { JsonSchemaType } from "@modelcontextprotocol/server";
import { type Fields, kind, message, text, ticket } from "./schema.js";
import { after, defineSharedTool, SharedRefusal } from "./shared-play.js";

/** The fields each commons action takes, as the kernel's `CommonsAction` names them; `admit` is optional. */
const ACTIONS: Record<string, readonly string[]> = {
  claim: [],
  build: ["exit", "returnExit", "name", "description"],
  describe: ["spaceId", "name", "description"],
  share: ["spaceId", "personaId"],
  access: ["spaceId", "entry"],
  make: ["recipeId"],
  name: ["objectId", "name", "description"],
  propose: ["settingId", "optionId"],
  vote: ["proposalId", "choice"],
};

const fields = [...new Set(Object.values(ACTIONS).flat())];

type Args = Record<string, string | undefined> & { admit?: readonly string[]; ticket?: string };

defineSharedTool<Args>({
  name: "shared_commons",
  commands: ["visitor.commons"],
  description: `Change the town's commons: claim a plot, build rooms on its lots from a space you own, describe them and set who may enter, make things from the town's materials by recipe and name them, or propose and vote on settings such as the market's hours.${after}`,
  properties: {
    token: text,
    kind: kind(...Object.keys(ACTIONS)),
    ...Object.fromEntries(
      fields.map((field): [string, JsonSchemaType] => [
        field,
        field === "entry" ? kind("open", "invited") : field === "choice" ? kind("yes", "no") : text,
      ]),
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
