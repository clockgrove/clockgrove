import { text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_tear",
  destructive: true,
  commands: ["visitor.tear"],
  keyed: true,
  description: `Tear up or break a photo or recording in your hands, for good: nobody here can view or play it again, the file and words of one a player brought are erased, and the world records that you did it. It can't be undone, so the first call only warns, with code \`confirmation-required\`, the loss in \`reason\` and a \`confirm\`: tell your player, and only on their yes call again with the same \`target\` and that \`confirm\`. \`target\` is its id or name from shared_look.${after}`,
  properties: { token: text, target: text, confirm: text },
  optional: ["confirm"],
  run: (shared, { token, target, confirm }) =>
    shared.act(token!, "tear", {
      target,
      ...(confirm !== undefined && { confirmCommandId: confirm }),
    }),
});
