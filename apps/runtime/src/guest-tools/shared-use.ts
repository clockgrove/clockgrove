import { TENDING_USES } from "@clockgrove/kernel";
import { kind, text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_use",
  commands: ["visitor.use"],
  keyed: true,
  description: `Use a thing you hold on another, or on a character or an animal here: show it, feed them with it, lead them on it (unlead lets go) or bind a wound with it. What works follows from the thing and the body, by the ids a look listed.${after}`,
  properties: {
    token: text,
    toolId: text,
    targetId: text,
    use: kind("strike", "pry", "open", "consume", ...TENDING_USES),
  },
  run: (shared, { token, ...use }) => shared.act(token!, "use", use),
});
