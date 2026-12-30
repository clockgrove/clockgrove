import { fromJsonSchema } from "@modelcontextprotocol/server";
import type { observation } from "../first-moves.js";
import { guestActions } from "./private-play.js";
import { defineGuestTool } from "./registry.js";
import { FILE_WORDS, type Fields, game, object, presents, turnMedia } from "./schema.js";
import { turnContent } from "./turn-content.js";

defineGuestTool({
  names: ["look"],
  register({ server, call, answer, shared }) {
    server.registerTool(
      "look",
      {
        description:
          "Everything you can act on now: the place, exits, visible things and your inventory (id, name, description), the people here (id, name, kind) and the typed actions accepted now." +
          FILE_WORDS,
        inputSchema: fromJsonSchema(
          object(
            {
              ...game,
              presents,
              turnMedia,
              clip: {
                type: "string",
                pattern: "^[0-9a-f]{64}$",
                description: "Collect a pending private radio play with this player\u2019s token.",
              },
            },
            ["presents", "turnMedia", "clip"],
          ),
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
        if (!("structuredContent" in result)) return result;
        const extra = await turnContent(
          shared,
          gameId,
          token,
          args as Fields,
          result.structuredContent.answer as Record<string, unknown>,
        );
        return {
          ...result,
          structuredContent: {
            ...result.structuredContent,
            ...(extra.available && { available: extra.available }),
            ...(extra.clip && { clip: extra.clip }),
          },
          content: [...result.content, ...extra.content],
        };
      },
    );
  },
});
