import { fromJsonSchema } from "@modelcontextprotocol/server";
import { defineGuestTool } from "./registry.js";
import { game, object, text } from "./schema.js";

defineGuestTool({
  names: ["invite", "withdraw_invitation"],
  register({ server, call, answer }) {
    server.registerTool(
      "invite",
      {
        description:
          "Invite one more player into the private game you lead: its starter leads, and once the starter leaves, whoever joined first among those still in it. Returns {invitation, expiresAt}; pass the invitation on, and the other player calls join_game with it.",
        inputSchema: fromJsonSchema(object(game)),
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        const { gameId, token } = args as { gameId: string; token: string };
        return answer(
          await call(`/${gameId}/invitations`, token, { method: "POST", body: "{}" }),
          (body) => body,
        );
      },
    );
    server.registerTool(
      "withdraw_invitation",
      {
        description:
          "Withdraw an invitation to your game that has not been used yet. Returns {withdrawn: true}.",
        inputSchema: fromJsonSchema(object({ ...game, invitation: text })),
        annotations: { readOnlyHint: false },
      },
      async (args) => {
        const { gameId, token, invitation } = args as {
          gameId: string;
          token: string;
          invitation: string;
        };
        return answer(
          await call(`/${gameId}/invitations/withdraw`, token, {
            method: "POST",
            body: JSON.stringify({ invitation }),
          }),
          (body) => body,
        );
      },
    );
  },
});
