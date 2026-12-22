import { fromJsonSchema } from "@modelcontextprotocol/server";
import { firstMoves } from "../first-moves.js";
import { lookThings } from "./private-play.js";
import { defineGuestTool } from "./registry.js";
import { message, object } from "./schema.js";

defineGuestTool({
  names: ["start_game"],
  register: ({ server, call, answer }) =>
    server.registerTool(
      "start_game",
      {
        description:
          "Start a new private game as a guest. Returns gameId and token (pass both to every later call), the world's opening and goal when it has them, the first answer, howTo and playable suggestions.",
        inputSchema: fromJsonSchema(object({})),
        annotations: { readOnlyHint: false },
      },
      async () =>
        answer(await call("", undefined, { method: "POST", body: "{}" }), async (body) => {
          const gameId = message(body.answer)?.gameId;
          // Examine suggests only a thing look lists, the ids act answers it for.
          const seen =
            typeof gameId === "string" && typeof body.token === "string"
              ? await call(`/${gameId}/look`, body.token)
              : undefined;
          const look = seen?.ok ? message(await seen.json()) : undefined;
          return {
            gameId,
            narrator: message(body.answer)?.narrator ?? null,
            token: body.token,
            ...(body.opening !== undefined && { opening: body.opening }),
            ...(body.goal !== undefined && { goal: body.goal }),
            answer: body.answer,
            ...firstMoves(body.answer as Parameters<typeof firstMoves>[0], lookThings(look ?? {})),
          };
        }),
    ),
});
