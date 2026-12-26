import { fromJsonSchema } from "@modelcontextprotocol/server";
import type { observation } from "../first-moves.js";
import { guestActions } from "./private-play.js";
import { defineGuestTool } from "./registry.js";
import { appOnly, game, object, presents } from "./schema.js";

import { turnContent } from "./turn-content.js";

defineGuestTool({
  names: ["look", "view_state"],
  register({ server, call, answer, shared }) {
    for (const name of ["look", "view_state"]) {
      server.registerTool(
        name,
        {
          ...(name === "view_state" && { _meta: appOnly }),
          description:
            "Everything you can act on now: the place, exits, visible things and your inventory (id, name, description), the people here (id, name, kind) and the typed actions accepted now.",
          inputSchema: fromJsonSchema(
            name === "look" ? object({ ...game, presents }, ["presents"]) : object(game),
          ),
          annotations: { readOnlyHint: true },
        },
        async (args) => {
          const { gameId, token } = args as { gameId: string; token: string };
          const result = await answer(await call(`/${gameId}/look`, token), (body) => {
            const view = body.answer as Parameters<typeof observation>[0];
            return {
              ...body,
              people: [...view.people, { id: view.guestId, name: "you" }],
              actions: guestActions(body),
            };
          });
          if (name !== "look" || !("structuredContent" in result)) return result;
          const extra = await turnContent(
            shared,
            gameId,
            token,
            (args as { presents?: string }).presents,
            result.structuredContent.answer as Record<string, unknown>,
          );
          return { ...result, content: [...result.content, ...extra] };
        },
      );
    }
  },
});
