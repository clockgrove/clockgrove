// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5.6
// test-claim: A world without the shared-guest opt-in or a visitor policy refuses every shared tool
//   with its plain reason, and its private game has no referee and scores the gallery without
//   ending
import { expect, it } from "vitest";
import { guestWorlds, moveNorth, playground, REFUSED, scratch } from "./guest-shared-world.js";

it("keeps guests out of the shared space of a world without the opt-in or a visitor policy", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const [closed, plain] = await Promise.all([
    start("closed", false),
    start("plain", false, playground),
  ]);
  expect(closed.instructions).toContain(
    "Use only the current world's narrator style when present.",
  );
  expect(closed.instructions).not.toContain("No narrator voice is declared.");
  const off = (await closed.call("start_game")).value;
  expect(off.narrator).toBeNull();
  const refused = await closed.call("act", {
    gameId: off.gameId,
    token: off.token,
    action: { kind: "attempt", text: scratch },
  });
  expect(refused.value).toMatchObject({
    turn: 0,
    refusal: {
      code: "referee-off",
      reason:
        "Free-form words are switched off in this world. Named actions still work; try one of the actions look lists.",
    },
  });
  expect(refused.value).not.toHaveProperty("ruling");

  // The gallery scores without ending this game. Both north moves are turn one.
  const player = { gameId: off.gameId, token: off.token };
  const places = await closed.listen("visitor.place", player, "poll");
  await closed.call("act", { ...player, action: moveNorth });
  const gallery = (await closed.call("look", player)).value.place;
  expect(gallery.name).toBe("Chart gallery");
  await places({ placeId: gallery.id }, false);
  const undo = await fetch(`${closed.world.origin}/v1/private-games/${off.gameId}/undo`, {
    method: "POST",
    headers: { authorization: `Bearer ${off.token}`, "content-type": "application/json" },
    body: "{}",
  });
  expect(undo.ok).toBe(true);
  await places({ placeId: (await closed.call("look", player)).value.place.id }, false);
  await closed.call("act", { ...player, action: moveNorth });
  await places({ placeId: gallery.id });

  // Without the opt-in, or with no visitor policy at all, every shared tool refuses with the
  // world's plain reason (never an authorization challenge).
  for (const [name, args] of [
    ["shared_join", {}],
    ["shared_look", { token: "t" }],
    ["shared_go", { token: "t", exit: "north" }],
    ["shared_attempt", { token: "t", text: scratch }],
    ["shared_emote", { token: "t", text: "waves" }],
    ["shared_say", { token: "t", text: "Hi." }],
    ["shared_whisper", { token: "t", personId: "p", text: "Hi." }],
    ["shared_wait", { token: "t" }],
    ["shared_retry", { token: "t", retry: "e30" }],
    ["shared_open", { token: "t", eventIds: ["event"] }],
  ] as const) {
    const replies = await Promise.all([closed.call(name, args), plain.call(name, args)]);
    for (const refused of replies) {
      expect(refused.error).toBe(true);
      expect(refused.text).toContain(REFUSED);
    }
  }
});
