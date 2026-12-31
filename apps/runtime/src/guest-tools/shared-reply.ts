import { text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "reply",
  commands: ["visitor.reply"],
  keyed: true,
  description: `Answer a photo or recording that a player brought, in your hands or in reach, with one you brought yourself (\`bring\`) and have in your hands. The two are linked: \`play_why\` on either one says so. \`target\` is the one you answer, \`with\` your own, each by its id or name from \`play_look\`. Yours stays in your hands: put it down for others to find.${after}`,
  properties: { token: text, target: text, with: text },
  run: (shared, args) => shared.act(args.token!, "reply", { target: args.target, with: args.with }),
});
