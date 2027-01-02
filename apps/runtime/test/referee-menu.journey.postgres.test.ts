// test-tier: 1
// test-seconds: 40
// test-claim: Typed play reaches both ends and the middle of a crowded menu, resolves sound targets and preserves small-menu cost.
// test-reason: The play tool routes a guest's words through the Worker and PostgreSQL.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { adminSql } from "./admin-sql.js";
import { guestWorlds, moveNorth, pair, scratch, startWorld } from "./guest-shared-world.js";

const unrelated = "Orbit the moon.";
const clap = "Clap my hands.";
const whistle = "Whistle toward p290.";
const take = "Take passage 150.";
const inspect = "What is that desk made of?";
const first = { kind: "mark", grade: 1, ...pair };
const last = { kind: "pickup", objectId: "beacon.hammer" };
const pick = "Pick up the hammer.";
const middle = { kind: "move", exit: "p150" };
it("chooses through a crowded menu", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "crowd-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const { call, close } = await startWorld(work, worker, true, undefined, {
      database: { fixture, mode: "provision", manualReactions: true },
      time: "play",
      // Each of 301 extra ways offers going, looking along it and asking the keeper to go.
      policy: (policy) => ({
        entities: policy.entities.map((item) =>
          item.id === "beacon.master" ? { ...item, manner: { heeds: ["go"] } } : item,
        ),
        spaces: policy.spaces.map((room) =>
          room.id === "beacon.hall"
            ? {
                ...room,
                exits: [
                  ...room.exits,
                  ...Array.from({ length: 301 }, (_, i) => ({
                    name: "p" + i,
                    to: "beacon.gallery",
                  })),
                ],
              }
            : room,
        ),
      }),
      refereeScript: {
        [unrelated]: { kind: "none" },
        [scratch]: first,
        [clap]: { kind: "act", act: { kind: "clap" }, answers: { first: "none" } },
        [whistle]: { kind: "act", act: { kind: "whistle" }, answers: { first: "302" } },
        [inspect]: { kind: "act", act: { kind: "examine" }, answers: { first: "5" } },
        // Both north and pickup advance. The comparison must resolve to the last act.
        [pick]: [
          { kind: "none" },
          { kind: "act", act: moveNorth },
          { kind: "act", act: last },
          { kind: "act", act: last },
        ],
        [take]: { kind: "act", act: middle },
      },
    });
    try {
      const { token } = (await call("play_join")).value;
      const play = async (words: string) =>
        (await call("play_act", { token, words })).value.outcome;
      expect(await play(unrelated)).toMatchObject({ status: "refused", code: "no-effect" });
      // The first effect and the first named act (which still needs its target).
      expect(await play(inspect)).toMatchObject({
        status: "committed",
        ruling: { act: { kind: "examine", target: "beacon.desk" } },
      });
      expect(await play(scratch)).toMatchObject({
        status: "committed",
        ruling: { mark: 1, ...pair },
      });
      expect(await play(clap)).toMatchObject({
        status: "committed",
        ruling: { act: { kind: "clap" } },
      });
      expect(await play(whistle)).toMatchObject({
        status: "committed",
        ruling: { act: { kind: "whistle", at: "p290" } },
      });
      expect(await play(pick)).toMatchObject({ status: "committed", ruling: { act: last } });
      expect(await play(take)).toMatchObject({ status: "committed", ruling: { act: middle } });
      expect(
        await adminSql(
          fixture.environment,
          "SELECT count(*) FROM clockgrove.feature_model_calls WHERE evidence->>'feature'='visitor-words'",
        ),
      ).toBe("36");
      expect(
        await adminSql(
          fixture.environment,
          "SELECT count(*) FROM clockgrove.usage_reservations WHERE source='private_referee'",
        ),
      ).toBe("0");
    } finally {
      await close();
    }
  });
});
it("uses one call for a small menu", async ({ onTestFinished }) => {
  const claim = { kind: "own-claim", objectId: "beacon.desk" };
  const { call, fixture } = await (await guestWorlds(onTestFinished))("small", true, undefined, {
    time: "play",
    refereeScript: {
      "I'll claim the desk.": { kind: "act", act: claim },
      [unrelated]: { kind: "none" },
      "Go north": { kind: "act", act: moveNorth },
    },
  });
  const { token, may } = (await call("play_join")).value;
  expect([...may.inputs, ...may.act].map(({ kind }) => kind)).not.toContain("own-claim");
  const play = async (words: string) => (await call("play_act", { token, words })).value.outcome;
  const refusal = await play(unrelated);
  expect(refusal).toMatchObject({ status: "refused", code: "no-effect" });
  expect(refusal.reason).toContain("You could");
  expect(refusal.reason).not.toContain("as your own");
  expect(await play("I'll claim the desk.")).toMatchObject({
    status: "committed",
    ruling: { act: claim },
  });
  expect(await play("Go north")).toMatchObject({ status: "committed", ruling: { act: moveNorth } });
  expect(
    await adminSql(
      fixture!.environment,
      "SELECT count(*) FROM clockgrove.feature_model_calls WHERE evidence->>'feature'='visitor-words'",
    ),
  ).toBe("3");
});
