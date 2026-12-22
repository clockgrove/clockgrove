import { text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_attempt",
  commands: ["visitor.referee"],
  keyed: true,
  description: `Try an action in the player's exact words for the world's AI referee.${after}`,
  properties: { token: text, text },
  run: (shared, args) => shared.act(args.token!, "referee", { action: args.text }),
});
