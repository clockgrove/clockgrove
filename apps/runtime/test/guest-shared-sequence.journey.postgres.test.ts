// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: One guest message moves through successive places in order and reports a refusal
//   and the untouched tail, with ordinary per-act receipts on retry.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("answers every act in order and stops at the first refusal", async ({ onTestFinished }) => {
  const { call } = await (await guestWorlds(onTestFinished))("sequence", true);
  const { token } = (await call("shared_join")).value;
  const go = (exit: string) => ({ tool: "shared_go", exit, key: `walk-${exit}` });
  const sequence = (...acts: object[]) => call("shared_sequence", { token, acts });
  const there = await sequence(go("north"), go("up"));
  expect(there.structured).toMatchObject({
    results: [
      {
        position: 1,
        tool: "shared_go",
        outcome: { status: "committed", placeId: "beacon.gallery" },
      },
      { position: 2, tool: "shared_go", outcome: { status: "committed", placeId: "beacon.tower" } },
    ],
  });
  const back = [go("down"), go("nowhere"), go("south"), { tool: "shared_say", text: "Home!" }];
  const answer = await sequence(...back);
  expect(answer.value).toEqual(answer.structured);
  expect(answer.structured).toMatchObject({
    results: [
      { position: 1, outcome: { status: "committed", placeId: "beacon.gallery" } },
      { position: 2, outcome: { status: "refused", code: "no-exit" } },
      { position: 3, tool: "shared_go", outcome: { status: "skipped", stoppedAt: 2 } },
      { position: 4, tool: "shared_say", outcome: { status: "skipped", stoppedAt: 2 } },
    ],
  });
  expect((await sequence(...back)).structured).toEqual(answer.structured);
  const conflict = await sequence({ ...go("south"), key: "walk-down" }, go("south"));
  expect(conflict.structured).toMatchObject({
    results: [
      { position: 1, outcome: { status: "refused", refusal: { error: "key-reused" } } },
      { position: 2, outcome: { status: "skipped", stoppedAt: 1 } },
    ],
  });
  const refused = await sequence(
    { tool: "shared_whisper", personId: "absent", text: "Hello." },
    go("south"),
  );
  expect(refused.structured).toMatchObject({
    results: [
      { position: 1, outcome: { status: "refused", refusal: { error: "unknown-id" } } },
      { position: 2, outcome: { status: "skipped", stoppedAt: 1 } },
    ],
  });
  expect((await call("shared_look", { token })).value.place.id).toBe("beacon.gallery");
});
