import { text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_attempt",
  destructive: true,
  commands: ["visitor.referee"],
  keyed: true,
  description: `Do what the player says, in their exact words: an AI picks the one act of this world's list that fits, and it happens as if named, or none does and nothing happens. Tearing something up is only warned of (\`confirmation-required\`): on the player's yes, call shared_tear with the thing and the \`confirm\` given. After any other warning, on their yes send the same text with its \`confirm\`.${after}`,
  properties: { token: text, text, confirm: text },
  optional: ["confirm"],
  run: (shared, { token, text, confirm }) =>
    shared.act(token!, "referee", {
      action: text,
      ...(confirm !== undefined && { confirmCommandId: confirm }),
    }),
});
