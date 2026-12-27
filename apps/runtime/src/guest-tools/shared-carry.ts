import { recipientOf } from "./recipient.js";
import { kind, text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_carry",
  commands: ["visitor.mobility"],
  keyed: true,
  description: `Pick up a thing, drop one you hold, or give it to the person, character or animal \`toId\`, who may decline. At the entry, recall a shared thing another holds or a departed player left behind. Ids are those a look listed.${after}`,
  properties: {
    token: text,
    confirm: text,
    act: kind("pickup", "drop", "give", "recall"),
    thingId: text,
    toId: text,
  },
  optional: ["confirm", "toId"],
  async run(shared, { token, confirm, act, thingId, toId }) {
    const scope = await shared.scopeOf(token!);
    const action = {
      kind: act,
      objectId: thingId,
      ...(toId !== undefined && {
        recipient: recipientOf(await shared.lookAt(token!, scope), toId),
      }),
    };
    return shared.perform(token!, scope, "mobility", {
      action,
      ...(confirm !== undefined && { confirmCommandId: confirm }),
    });
  },
});
