import { recipientOf } from "./recipient.js";
import { kind, text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_ask",
  destructive: true,
  commands: ["visitor.ask"],
  keyed: true,
  description: `Ask a character here to do something: keep quiet about you (act quiet), go through \`exit\`, take, drop, light or extinguish \`thingId\`, give it to \`toId\` (your own personaId for yourself), use \`thingId\` on \`targetId\`, or teach you \`knowHow\`. They decide by their own rules: outcome.answer says done or later, and a refused outcome is their no, with its reason.${after}`,
  properties: {
    token: text,
    confirm: text,
    characterId: text,
    act: kind("quiet", "go", "take", "drop", "give", "use", "light", "extinguish", "teach"),
    exit: text,
    thingId: text,
    toId: text,
    targetId: text,
    use: kind("strike", "pry", "open", "consume"),
    knowHow: text,
  },
  optional: ["confirm", "exit", "thingId", "toId", "targetId", "use", "knowHow"],
  async run(
    shared,
    { token, confirm, characterId, act, exit, thingId, toId, targetId, use, knowHow },
  ) {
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
      ...(knowHow !== undefined && { knowHow }),
    };
    return shared.perform(token!, scope, "ask", {
      characterId,
      action,
      ...(confirm !== undefined && { confirmCommandId: confirm }),
    });
  },
});
