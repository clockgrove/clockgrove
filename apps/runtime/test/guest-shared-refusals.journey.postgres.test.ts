// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5.6
// test-claim: A world without the shared-guest opt-in or a visitor policy refuses every shared tool
//   with its plain reason
import { expect, it } from "vitest";
import { guestWorlds, playground, REFUSED, scratch } from "./guest-shared-world.js";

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
  // Without the opt-in, or with no visitor policy at all, every shared tool refuses with the
  // world's plain reason (never an authorization challenge).
  for (const [name, args] of [
    ["play_join", {}],
    ["scene", { token: "t" }],
    ["go", { token: "t", exit: "north" }],
    ["attempt", { token: "t", text: scratch }],
    ["emote", { token: "t", text: "waves" }],
    ["say", { token: "t", text: "Hi." }],
    ["whisper", { token: "t", personId: "p", text: "Hi." }],
    ["wait", { token: "t" }],
    ["play_act", { token: "t", retry: "e30" }],
    ["play_why", { token: "t", eventIds: ["event"] }],
  ] as const) {
    const replies = await Promise.all([closed.call(name, args), plain.call(name, args)]);
    for (const refused of replies) {
      expect(refused.error).toBe(true);
      expect(refused.text).toContain(REFUSED);
    }
  }
});
