import { definePlayTool } from "./play.js";
import { text } from "./schema.js";

definePlayTool<{ token: string; personId: string }>({
  name: "play_remove",
  description:
    "Remove another player by their id in play_look. Only the person who started the world, or the owner in a town, can do this. They leave what they held behind. Existing invitations stop working. Returns {removed: true}.",
  properties: { token: text, personId: text },
  run: async ({ required, scopeOf }, { token, personId }) =>
    required("runtime", "/v1/runtime/private-worlds/remove", token, {
      version: 1,
      ...(await scopeOf(token)),
      personId,
    }),
});
