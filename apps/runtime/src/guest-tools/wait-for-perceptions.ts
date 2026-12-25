import { fromJsonSchema } from "@modelcontextprotocol/server";
import { defineGuestTool } from "./registry.js";
import { appOnly, game, object } from "./schema.js";

defineGuestTool({
  names: ["wait_for_perceptions", "view_perceptions"],
  register({ server, call, answer }) {
    for (const name of ["wait_for_perceptions", "view_perceptions"])
      server.registerTool(
        name,
        {
          ...(name === "view_perceptions" && { _meta: appOnly }),
          description:
            "Without taking a turn, read perceptions after a journal position (initially 0). Wait up to waitMs milliseconds for the next one. Resume from the last returned position.",
          annotations: { readOnlyHint: true },
          inputSchema: fromJsonSchema({
            ...object({
              ...game,
              after: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
              // GET /perceptions in docs/protocols/private-games/perceptions.md.
              waitMs: { type: "integer", minimum: 0, maximum: 30_000 },
            }),
            required: [...Object.keys(game), "after"],
          }),
        },
        async (args) => {
          const {
            gameId,
            token,
            after,
            waitMs = 0,
          } = args as {
            gameId: string;
            token: string;
            after: number;
            waitMs?: number;
          };
          return answer(
            await call(`/${gameId}/perceptions?after=${after}&waitMs=${waitMs}`, token),
            (body) => body,
          );
        },
      );
  },
});
