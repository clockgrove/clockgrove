import { text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_examine",
  commands: ["visitor.examine"],
  keyed: true,
  description: `Examine this place (target "here"), another visible player (their person id), or a thing here or in your hands. \`examined\` tells plain facts, open belongings or writing, as far as your senses reach and you can read. It takes no time, and whoever sees you sees you look. \`target\` for a thing is its id or name from shared_look.${after}`,
  properties: { token: text, target: text },
  run: (shared, { token, target }) => shared.act(token!, "examine", { target }),
});
