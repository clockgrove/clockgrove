import { text, ticket } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_emote",
  commands: ["visitor.emote"],
  keyed: true,
  description: `Emote to everyone here.${after}`,
  properties: { token: text, text, ticket },
  optional: ["ticket"],
  run: (shared, args) => shared.act(args.token!, "emote", { text: args.text }, args.ticket),
});
