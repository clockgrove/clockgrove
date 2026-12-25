import { text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_examine",
  commands: ["visitor.examine"],
  keyed: true,
  description: `Look closely at one thing here or in your hands. \`examined\` tells what it's made of, how it is and what is written on it, as far as your senses reach and you can read. It takes no time, and whoever sees you sees you look. \`target\` is its id or name from shared_look.${after}`,
  properties: { token: text, target: text },
  run: (shared, { token, target }) => shared.act(token!, "examine", { target }),
});
