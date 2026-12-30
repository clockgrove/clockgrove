import { fromJsonSchema } from "@modelcontextprotocol/server";
import { defineGuestTool } from "./registry.js";
import { FILE_WORDS, game, object } from "./schema.js";

defineGuestTool({
  names: ["recap"],
  register: ({ server, call, answer }) =>
    server.registerTool(
      "recap",
      {
        description:
          "Recover your place, carried things, score, goals and recent answers with positions for why." +
          FILE_WORDS,
        annotations: { readOnlyHint: true },
        inputSchema: fromJsonSchema(object(game)),
      },
      async (args) => {
        const { gameId, token } = args as { gameId: string; token: string };
        return answer(await call(`/${gameId}/recap?guest=1`, token), (body) => body);
      },
    ),
});
