// test-tier: 1
// test-seconds: 15
// test-claim: A lone player claims, allows a resident and releases a thing by words in town and in private.
// test-reason: Exercise the interpreter's real offers and command dispatch in both running worlds.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";

it("manages ownership by words before anyone else joins", async ({ onTestFinished }) => {
  const objectId = "beacon.desk";
  const script = {
    "I'll claim the desk.": act("own-claim", { objectId }),
    "Let the keeper use my desk.": act("own-allow", { objectId, to: "beacon.master" }),
    "I give up my claim on the desk.": act("own-release", { objectId }),
  };
  const { call, world } = await (await guestWorlds(onTestFinished))(
    "solo-ownership",
    true,
    undefined,
    {
      time: "either",
      behavior: { ownership: { schemaVersion: 1 } },
      refereeScript: script,
    },
  );
  const town = (await call("play_join")).value;
  const own = (await call("play_start", { token: town.token, key: "own" })).value;
  expect(own.world.worldId).not.toBe(world.scope.worldId);
  for (const { token, may } of [town, own]) {
    expect(may.inputs).toContainEqual({ kind: "own-claim" });
    for (const [words, choice] of Object.entries(script)) {
      const { value } = await call("play_act", { token, words });
      expect(value.outcome).toMatchObject({ status: "committed", ruling: { act: choice.act } });
    }
  }
});
