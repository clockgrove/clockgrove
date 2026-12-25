import { text, ticket } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_attempt",
  commands: ["visitor.referee"],
  keyed: true,
  description: `Do what the player says, in their exact words: an AI picks the one act of this world's list that fits, and it happens as if named, or none does and nothing happens. Tearing something up is only warned of (\`confirmation-required\`): on the player's yes, call shared_tear with the thing and the \`confirm\` given.${after}`,
  properties: { token: text, text, ticket },
  optional: ["ticket"],
  run: (shared, args) => shared.act(args.token!, "referee", { action: args.text }, args.ticket),
});
