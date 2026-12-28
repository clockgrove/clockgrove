import { EXAMINATION_SENSES } from "@clockgrove/kernel";
import { kind, text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_examine",
  commands: ["visitor.examine"],
  keyed: true,
  description: `Examine this place (target "here"), another visible player (their person id), or a thing here or in your hands. \`examined\` tells plain facts, open belongings or writing, as far as your senses reach and you can read. Choose one sense with \`sense\` or omit it to use your usual senses. It takes no time, and whoever sees you sees you look. \`target\` for a thing is its id or name from shared_look.${after}`,
  properties: { token: text, target: text, sense: kind(...EXAMINATION_SENSES) },
  optional: ["sense"],
  run: (shared, { token, target, sense }) =>
    shared.act(token!, "examine", { target, ...(sense !== undefined && { sense }) }),
});
