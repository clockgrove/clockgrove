import { text, ticket } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_say",
  commands: ["visitor.say"],
  keyed: true,
  description: `Say something aloud to everyone here.${after}`,
  properties: { token: text, text, ticket },
  optional: ["ticket"],
  run: (shared, args) => shared.act(args.token!, "say", { text: args.text }, args.ticket),
});
