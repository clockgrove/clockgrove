import { fromJsonSchema } from "@modelcontextprotocol/server";
import { defineGuestTool } from "./registry.js";
import { game, object, text } from "./schema.js";

defineGuestTool({
  names: ["leave_game", "remove_visitor"],
  register({ server, call, answer }) {
    server.registerTool(
      "leave_game",
      {
        description:
          "Leave a private game others joined. What you hold stays where you stand, the game goes on without you, and your token for it stops working. Returns {left: true}.",
        inputSchema: fromJsonSchema(object(game)),
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      async (args) => {
        const { gameId, token } = args as { gameId: string; token: string };
        return answer(
          await call(`/${gameId}/leave`, token, { method: "POST", body: "{}" }),
          (body) => body,
        );
      },
    );
    server.registerTool(
      "remove_visitor",
      {
        description:
          "Remove another visitor from the private game you lead, by their id in look's people. It works as their leaving, and their token stops working. Returns {removed: true}.",
        inputSchema: fromJsonSchema(object({ ...game, personId: text })),
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      async (args) => {
        const { gameId, token, personId } = args as {
          gameId: string;
          token: string;
          personId: string;
        };
        return answer(
          await call(`/${gameId}/remove`, token, {
            method: "POST",
            body: JSON.stringify({ personId }),
          }),
          (body) => body,
        );
      },
    );
  },
});
