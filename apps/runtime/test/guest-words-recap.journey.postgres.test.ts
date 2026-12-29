// test-tier: 0
// test-seconds: 14
// test-claim: Only the author can recap the words and interpretation of rulings and named acts.
import { expect, it } from "vitest";
import { gold, guestWorlds, scratch } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";

it("recaps the player's own words and interpretations alone", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const go = "Off to see the charts.";
  const { call } = await start("words", true, undefined, {
    refereeScript: { [go]: act("move", { exit: "north" }) },
  });
  const { token } = (await call("shared_join")).value;
  const other = (await call("shared_join")).value.token;
  await call("shared_attempt", { token, text: "Try again." });
  await call("play_act", { token, words: gold, toolId: "beacon.hammer" });
  await call("shared_attempt", { token, text: "Mark the moon." });
  for (const text of [gold, scratch, go]) await call("shared_attempt", { token, text });
  const recap = (await call("play_recap", { token })).value;
  expect(recap.attempts).toEqual([
    { words: "Try again.", interpretation: { kind: "undecided" } },
    { words: gold, interpretation: { kind: "none" } },
    { words: "Mark the moon.", interpretation: { kind: "undecided" } },
    { words: gold, interpretation: { kind: "none" } },
    {
      words: scratch,
      interpretation: { kind: "mark", grade: 1, toolId: "beacon.hammer", targetId: "beacon.desk" },
    },
    { words: go, interpretation: { kind: "move", exit: "north" } },
  ]);
  const witness = (await call("play_recap", { token: other })).value;
  expect(witness.look).toBeDefined();
  expect(witness).not.toHaveProperty("attempts");
  for (const text of ["Try again.", "Mark the moon.", gold, scratch, go])
    expect(JSON.stringify(witness)).not.toContain(text);
});
