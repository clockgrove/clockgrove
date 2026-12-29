// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 5
// test-claim: Overlapping radio plays survive mixer contention and replay without paying twice.
import { afterEach, expect, it } from "vitest";
import { answer, closeRadioDesks, radioDesk } from "./radio-desk.js";

afterEach(closeRadioDesks);

it("keeps three overlapping radio plays without repeating paid speech or checks", async () => {
  const { post, calls } = await radioDesk();
  const play = () =>
    Promise.all([1, 2, 3].map((turn) => post("/radio", { answer: answer(turn, "Dry hall") })));
  const first = await play();
  expect(first.map(({ body }) => body.sent)).toEqual([true, true, true]);
  expect(calls.filter(({ kind }) => kind === "speech")).toHaveLength(3);
  expect(calls.filter(({ kind }) => kind === "transcribe")).toHaveLength(3);
  const paid = calls.length;
  expect(await play()).toEqual(first);
  expect(calls).toHaveLength(paid);
});
