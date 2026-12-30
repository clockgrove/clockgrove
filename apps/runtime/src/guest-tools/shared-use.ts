import { text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_use",
  destructive: true,
  commands: ["visitor.use"],
  keyed: true,
  description: `Use a choice from the world, including its toolId when given. To tend a character or an animal here: show it, feed them with it, lead them on it (unlead lets go) or bind a wound with it. What works follows from the thing and the body, by the ids a look listed.${after}`,
  properties: {
    token: text,
    confirm: text,
    toolId: text,
    targetId: text,
    use: text,
  },
  optional: ["confirm", "toolId"],
  run: (shared, { token, confirm, ...use }) =>
    shared.act(token!, "use", {
      ...use,
      ...(confirm !== undefined && { confirmCommandId: confirm }),
    }),
});
