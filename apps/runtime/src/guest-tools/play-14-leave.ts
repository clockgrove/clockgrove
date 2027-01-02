import { definePlayTool } from "./play.js";
import { playerHome } from "./player-worlds.js";
import { text } from "./schema.js";
import { SharedRefusal } from "./shared-play.js";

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
  run: async ({ command, scopeOf, ask }, { token, stepOut, peer, follow, permanent }, context) => {
    const scope = await scopeOf(token);
    const temporary = stepOut || peer !== undefined || follow !== undefined;
    if (permanent && (temporary || scope.worldId === (await playerHome(context)).worldId))
      throw new SharedRefusal({
        ok: false,
        status: 409,
        error: "invalid-departure",
        reason: "Leave permanently only for yourself in a private world, without stepping out.",
      });
    if (temporary)
      return {
        outcome: await command(token, scope, "stand", {
          stepOut: true,
          ...(peer !== undefined && { peer }),
          ...(follow !== undefined && { follow }),
        }),
      };
    const leaveId = await context.beforeLeave?.(token);
    const outcome = await command(
      token,
      scope,
      "leave",
      permanent ? { permanent } : {},
      undefined,
      undefined,
      undefined,
      { attempt: 1, leaveId },
    ).catch((error: unknown) => {
      if (error instanceof SharedRefusal) return error;
      throw error;
    });
    // Someone who only watches has no body to take out, so no act does it.
    if (
      (outcome instanceof SharedRefusal || outcome.status === "refused") &&
      (await ask("/v1/runtime/private-worlds/leave", token, { version: 1, ...scope, leaveId }))
        .status === 200
    )
      return {
        stoppedWatching: true,
        outcome: { status: "committed", text: "You no longer watch this world." },
      };
    if (outcome instanceof SharedRefusal) throw outcome;
    return { outcome };
  },
});
