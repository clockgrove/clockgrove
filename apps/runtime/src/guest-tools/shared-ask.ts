import { recipientOf } from "./recipient.js";
import { kind, text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_ask",
  commands: ["visitor.ask"],
  keyed: true,
  description: `Ask a character here to do something: go through \`exit\`, take or drop \`thingId\`, give it to \`toId\` (your own personaId for yourself), or use \`thingId\` on \`targetId\`. They decide by their own rules: outcome.answer says done or later, and a refused outcome is their no, with its reason.${after}`,
  properties: {
    token: text,
    characterId: text,
    act: kind("go", "take", "drop", "give", "use"),
    exit: text,
    thingId: text,
    toId: text,
    targetId: text,
    use: kind("strike", "pry", "open", "consume"),
  },
  optional: ["exit", "thingId", "toId", "targetId", "use"],
  async run(shared, { token, characterId, act, exit, thingId, toId, targetId, use }) {
    const scope = await shared.scopeOf(token!);
    const action = {
      kind: act,
      ...(exit !== undefined && { exit }),
      ...(thingId !== undefined && { [act === "use" ? "toolId" : "objectId"]: thingId }),
      ...(toId !== undefined && {
        recipient: recipientOf(await shared.lookAt(token!, scope), toId),
      }),
      ...(targetId !== undefined && { targetId }),
      ...(use !== undefined && { use }),
    };
    return shared.perform(token!, scope, "ask", { characterId, action });
  },
});
