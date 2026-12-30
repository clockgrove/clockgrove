import { fromJsonSchema } from "@modelcontextprotocol/server";
import { seated } from "./private-play.js";
import { defineGuestTool } from "./registry.js";
import { FILE_WORDS, game, object } from "./schema.js";

// Offered only to a program that sends its credential; an ordinary guest keeps their own token.
defineGuestTool({
  names: ["resume_game"],
  register: ({ server, call, program, answer }) =>
    program &&
    server.registerTool(
      "resume_game",
      {
        description:
          "Pick up a guest's private game this program started with start_game, from its gameId alone. Returns a fresh token for the same guest, the current answer, howTo and playable suggestions." +
          FILE_WORDS,
        inputSchema: fromJsonSchema(object({ gameId: game.gameId })),
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        const { gameId } = args as { gameId: string };
        return answer(await program.resume(gameId), seated(call));
      },
    ),
});
