// test-tier: 1
// test-seconds: 18
// test-claim: Humming Cave wins only on shelving the stone found by touch in darkness.
// test-reason: Private play, visitor discovery and shared scoring cross the Worker and PostgreSQL.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { writeHummingCave } from "../../../packages/simulator/test/fixtures/humming-cave.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { serving } from "./wickerfold-world.js";

it("wins Humming Cave by putting the stone found in darkness on the shelf", async ({
  onTestFinished,
}) => {
  const work = await mkdtemp(join(tmpdir(), "living-humming-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(work, "pack");
  await writeHummingCave(pack);
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, join(work, "games"));
    await serve("provision", async (_world, call) => {
      expect(await call("start_game")).toMatchObject({
        error: true,
        value: { error: "living-only" },
      });
      for (const together of [false, true]) {
        const start = await call("play_start");
        expect(start).toMatchObject({ error: false, value: { time: { moves: "play" } } });
        expect(start.value.may.act).not.toContainEqual({ kind: "touch" });
        const { token, invitation } = start.value;
        const friend = together ? (await call("play_join", { invitation })).value.token : token;
        const act = async (action: object) => {
          const reply = await call("play_act", { token, action });
          expect(reply, JSON.stringify([action, reply.value.outcome])).toMatchObject({
            error: false,
            value: { outcome: { status: "committed" } },
          });
          return reply.value;
        };
        const go = (exit: string) => act({ kind: "go", exit });
        const take = (thingId: string) => act({ kind: "carry", act: "pickup", thingId });
        const target = "cave.lantern";
        // The radio-cues walk, including the second light.
        await take(target);
        await go("mouth");
        await act({ kind: "light", target });
        expect(
          (await call("play_act", { token, action: { kind: "light", target } })).value.outcome,
        ).toMatchObject({
          status: "refused",
          code: "light-unchanged",
          reason: "It is already lit.",
        });
        const seep = await go("seep");
        expect(seep.may.refused).toContainEqual({ kind: "touch" });
        if (together) {
          expect(
            (await call("play_act", { token, action: { kind: "touch" } })).value.outcome,
          ).toMatchObject({ status: "refused", code: "state-condition" });
        }
        const dark = await act({ kind: "extinguish", target });
        expect(dark.may.act).toContainEqual({ kind: "touch" });
        const touch = await act({ kind: "touch" });
        expect(touch.outcome.found).toEqual([{ id: "visitor-object-1", name: "stone" }]);
        const objectId = touch.outcome.found[0].id;
        await take(objectId);
        await go("mouth");
        await go("hut");
        const games = async () => (await call("play_games", { token: friend })).value.ended;
        expect(await games()).toEqual([]);
        expect((await call("play_look", { token })).value.may.act).toContainEqual({
          kind: "put",
          objectId,
          containerId: "cave.shelf",
        });
        const placed = await act({ kind: "put", objectId, containerId: "cave.shelf" });
        expect(placed.outcome.performed).toEqual({ kind: "put", target: objectId });
        const win = { result: "win", score: 2 };
        expect(await games()).toMatchObject([
          { ending: "home", players: together ? [win, { result: "win", score: 1 }] : [win] },
        ]);
      }
    });
  });
});
