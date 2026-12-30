import { definePlayTool } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { text } from "./schema.js";

definePlayTool({
  name: "play_leave",
  destructive: true,
  commands: ["visitor.leave", "visitor.stand"],
  description:
    "Leave the world the player is in. What they hold stays behind as the world's own rule says, and everyone near sees them go. play_join with the same token brings them back unless they set permanent: true in a private world. Another player must remain to lead. Then only a new play invitation lets them return. Someone who only watches stops watching. Where time moves with play, stepOut: true only steps out for a while: they keep their place, the world's rule says what their body does, and their next act brings them back. peer, a persona id, steps that player out instead, who learns who did it when they return. follow names the persona id of someone in the room for a body that follows. Stepping out never lets the others skip ahead.",
  properties: {
    token: text,
    stepOut: { type: "boolean" },
    peer: text,
    follow: text,
    permanent: { type: "boolean" },
  },
  optional: ["stepOut", "peer", "follow", "permanent"],
  run: sharedRun("shared_leave"),
});
