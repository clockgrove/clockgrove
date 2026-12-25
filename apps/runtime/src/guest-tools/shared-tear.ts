import { text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_tear",
  commands: ["visitor.tear"],
  keyed: true,
  description: `Tear up or break a photo or recording in your hands, for good: its file and words are erased, nobody can view or play it again, and the world records that you did it. Ask your player first: it can't be undone. \`target\` is its id or name from shared_look.${after}`,
  properties: { token: text, target: text },
  run: (shared, args) => shared.act(args.token!, "tear", { target: args.target }),
});
