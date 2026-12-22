import { fromJsonSchema } from "@modelcontextprotocol/server";
import { firstMoves } from "../first-moves.js";
import { defineGuestTool } from "./registry.js";
import { message, object } from "./schema.js";

defineGuestTool({
  names: ["start_game"],
  register: ({ server, call, answer }) =>
    server.registerTool(
      "start_game",
      {
        description:
          "Start a new private game as a guest. Returns gameId and token (pass both to every later call), the world's opening when it has one, the first answer, howTo and playable suggestions.",
        inputSchema: fromJsonSchema(object({})),
        annotations: { readOnlyHint: false },
      },
      async () =>
        answer(await call("", undefined, { method: "POST", body: "{}" }), (body) => ({
          gameId: message(body.answer)?.gameId,
          narrator: message(body.answer)?.narrator ?? null,
          token: body.token,
          ...(body.opening !== undefined && { opening: body.opening }),
          answer: body.answer,
          ...firstMoves(body.answer as Parameters<typeof firstMoves>[0]),
        })),
    ),
});
