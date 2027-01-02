import { definePlayTool } from "./play.js";
import { text } from "./schema.js";

definePlayTool({
  name: "play_remove",
  destructive: true,
  description:
    "Remove another player, or someone who only watches, by their id in play_look. Only the current leader, or the owner in a shared world, can do this. They leave what they held behind. Existing invitations stop working. Returns {removed: true}.",
  properties: { token: text, personId: text },
  run: async ({ required, scopeOf }, { token, personId }) =>
    required("runtime", "/v1/runtime/private-worlds/remove", token, {
      version: 1,
      ...(await scopeOf(token)),
      personId,
    }),
});
