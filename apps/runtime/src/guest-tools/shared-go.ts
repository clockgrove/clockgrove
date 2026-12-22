import { text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_go",
  commands: ["visitor.move"],
  keyed: true,
  description: `Go through an exit, by the id a look listed.${after}`,
  properties: { token: text, exit: text },
  run: (shared, { token, exit }) => shared.act(token!, "move", { exit }),
});
