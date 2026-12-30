import { definePlayTool } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { kind, text } from "./schema.js";

definePlayTool({
  name: "play_invite",
  destructive: true,
  description:
    "Invite people to the world you lead to play (default) or watch until validUntil (UTC). Each invitation stays open independently. Set singleUse for one admission. To readmit a removed player, pass their persona id as personId for a single-use play invitation only they can use. Set withdraw to end all invitations of this kind.",
  properties: {
    token: text,
    kind: kind("play", "watch"),
    withdraw: { type: "boolean" },
    singleUse: { type: "boolean" },
    personId: text,
  },
  optional: ["kind", "withdraw", "singleUse", "personId"],
  run: sharedRun("invite_to_world"),
});
