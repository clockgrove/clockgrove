import { fromJsonSchema } from "@modelcontextprotocol/server";
import { seated, visitorName } from "./private-play.js";
import { defineGuestTool } from "./registry.js";
import { FILE_WORDS, object, text } from "./schema.js";

defineGuestTool({
  names: ["join_game"],
  register: ({ server, call, answer }) =>
    server.registerTool(
      "join_game",
      {
        description:
          "Join another visitor's private game with the invitation they passed on, instead of start_game. Returns what start_game returns: that game's gameId, your own token, its opening and goal when it has them, your first answer, howTo and suggestions." +
          FILE_WORDS,
        inputSchema: fromJsonSchema({
          ...object({ invitation: text, name: visitorName }),
          required: ["invitation"],
        }),
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        const { invitation, name } = args as { invitation: string; name?: string };
        const body = JSON.stringify(name === undefined ? { invitation } : { invitation, name });
        return answer(await call("/join", undefined, { method: "POST", body }), seated(call));
      },
    ),
});
