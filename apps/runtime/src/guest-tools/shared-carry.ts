import { checkActFields } from "./play.js";
import { recipientOf } from "./recipient.js";
import { kind, text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_carry",
  destructive: true,
  commands: ["visitor.mobility"],
  keyed: true,
  description: `Pick up or drop a thing, or offer it to \`toId\`, who may decline. For a player gift, use its id from gifts as thingId to accept, decline or withdraw. At the entry, recall a shared thing another holds or a departed player left behind. Ids are those a look listed.${after}`,
  properties: {
    token: text,
    confirm: text,
    act: kind("pickup", "drop", "give", "recall", "accept", "decline", "withdraw"),
    thingId: text,
    toId: text,
  },
  optional: ["confirm", "toId"],
  async run(shared, { token, confirm, act, thingId, ...args }) {
    checkActFields(act!, args, act === "give" ? ["toId"] : []);
    const { toId } = args;
    const scope = await shared.scopeOf(token!);
    const action =
      act === "accept" || act === "decline" || act === "withdraw"
        ? { kind: act + "-gift", giftId: thingId }
        : {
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
