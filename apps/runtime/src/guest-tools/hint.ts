import { fromJsonSchema } from "@modelcontextprotocol/server";
import { defineGuestTool } from "./registry.js";
import { game, kind, object } from "./schema.js";

defineGuestTool({
  names: ["hint"],
  register: ({ server, call, answer }) =>
    server.registerTool(
      "hint",
      {
        description:
          "Ask for the game's own hint. Start with nudge (default), then request pointer and finally answer if the player wants more help.",
        annotations: { readOnlyHint: true },
        inputSchema: fromJsonSchema({
          ...object({ ...game, level: kind("nudge", "pointer", "answer") }),
          required: Object.keys(game),
        }),
      },
      async (args) => {
        const {
          gameId,
          token,
          level = "nudge",
        } = args as {
          gameId: string;
          token: string;
          level?: string;
        };
        return answer(await call(`/${gameId}/guest-hint?level=${level}`, token), (body) => body);
      },
    ),
});
