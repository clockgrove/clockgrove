import { text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_bring",
  commands: ["visitor.bring"],
  keyed: true,
  description: `Bring a photo or recording the media desk passed into this place: it becomes a thing in your hands, \`thingId\` in the outcome, that you can carry, hide, put down or give. \`item\` is the desk's item id from its receipt.${after}`,
  properties: { token: text, item: { type: "string", pattern: "^[0-9a-f-]{36}$" } },
  run: (shared, args) => shared.act(args.token!, "bring", { item: args.item }),
});
