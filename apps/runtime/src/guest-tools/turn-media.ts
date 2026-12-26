import { fromJsonSchema } from "@modelcontextprotocol/server";
import { defineGuestTool } from "./registry.js";
import { type Fields, game, object } from "./schema.js";

defineGuestTool({
  names: ["turn_media"],
  register({ server, shared, answer }) {
    server.registerTool(
      "turn_media",
      {
        description:
          "When the player asks, switch pictures or sound clips on or off for their private game. Both start off. Leave a switch out to keep it. On look and act, pass what this app presents each time. Text gets picture descriptions and clip transcripts.",
        inputSchema: fromJsonSchema(
          object({ ...game, pictures: { type: "boolean" }, sound: { type: "boolean" } }, [
            "pictures",
            "sound",
          ]),
        ),
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      async (args) => {
        const { gameId, token, pictures, sound } = args as Fields;
        return answer(
          await shared.send("games", `/internal/turn-media/${gameId}/preferences`, String(token), {
            pictures,
            sound,
          }),
          (value) => value,
        );
      },
    );
  },
});
