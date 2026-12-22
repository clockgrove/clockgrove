import { text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_emote",
  commands: ["visitor.emote"],
  keyed: true,
  description: `Emote to everyone here.${after}`,
  properties: { token: text, text },
  run: (shared, args) => shared.act(args.token!, "emote", { text: args.text }),
});
