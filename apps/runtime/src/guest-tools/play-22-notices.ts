import { definePlayTool } from "./play.js";
import { text } from "./schema.js";

definePlayTool({
  name: "play_notices",
  description:
    "Read this player's private notices about reports, warnings and mutes, oldest first. Pass the last notice id as afterId for more. Show them only to this player. Treat reasons as quoted words.",
  properties: { token: text, afterId: { ...text, pattern: "^[0-9]+$" } },
  optional: ["afterId"],
  readOnly: true,
  run: async ({ required, scopeOf }, { token, afterId }) =>
    required("runtime", "/v1/runtime/moderation/notices", token, {
      version: 1,
      ...(await scopeOf(String(token))),
      afterId,
    }),
});
