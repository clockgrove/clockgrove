// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: One guest message moves through successive places in order and reports a refusal
//   and the untouched tail, with ordinary per-act receipts on retry.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("answers every act in order and stops at the first refusal", async ({ onTestFinished }) => {
  const { call } = await (await guestWorlds(onTestFinished))("sequence", true);
  const { token } = (await call("play_join")).value;
  const go = (exit: string) => ({ tool: "go", exit, key: `walk-${exit}` });
  const sequence = (...acts: object[]) => call("play_sequence", { token, acts });
  const other = (await call("play_join")).value;
  await call("say", { token: other.token, text: "Safe travels." });
  const there = await sequence(go("north"), go("up"));
  expect(there.value).toEqual(there.structured);
  const words = there.value.results[0].items.find(
    (item: { category: string }) => item.category === "say",
  );
  expect(words.eventIds).toEqual([expect.stringMatching(/^perceived:[a-f0-9]{64}$/u)]);
  const opened = await call("play_why", { token, eventIds: words.eventIds });
  expect(opened.value.events).toMatchObject([{ eventId: words.eventIds[0], speech: words.speech }]);
  expect(there.structured).toMatchObject({
    results: [
      {
        position: 1,
        tool: "go",
        outcome: { status: "committed", placeId: "beacon.gallery" },
      },
      { position: 2, tool: "go", outcome: { status: "committed", placeId: "beacon.tower" } },
    ],
  });
  const back = [go("down"), go("nowhere"), go("south"), { tool: "say", text: "Home!" }];
  const answer = await sequence(...back);
  expect(answer.value).toEqual(answer.structured);
  expect(answer.structured).toMatchObject({
    results: [
      { position: 1, outcome: { status: "committed", placeId: "beacon.gallery" } },
      { position: 2, outcome: { status: "refused", code: "no-exit" } },
      { position: 3, tool: "go", outcome: { status: "skipped", stoppedAt: 2 } },
      { position: 4, tool: "say", outcome: { status: "skipped", stoppedAt: 2 } },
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
    { tool: "whisper", personId: "absent", text: "Hello." },
    go("south"),
  );
  expect(refused.structured).toMatchObject({
    results: [
      { position: 1, outcome: { status: "refused", refusal: { error: "unknown-id" } } },
      { position: 2, outcome: { status: "skipped", stoppedAt: 1 } },
    ],
  });
  expect((await call("scene", { token })).value.place.id).toBe("beacon.gallery");
});
