// test-tier: 1
// test-seconds: 40
// test-claim: The Lighthouse gallery, tower and hammer walks win with their original points.
// test-reason: Private birth, guest commands and game settlement cross the Worker and PostgreSQL.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { writePrivateLighthouse } from "../../../packages/simulator/test/fixtures/private-lighthouse.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { serving } from "./wickerfold-world.js";

it("wins the private Lighthouse walks with the recorded inputs", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "living-lighthouse-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const worker = bundleLocalWorker(work);
  for (const route of ["tower", "hammer", "gallery"] as const) {
    const pack = join(work, route);
    await writePrivateLighthouse(pack, route);
    await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
      const serve = serving(fixture, worker, pack, join(work, route + "-games"));
      await serve("provision", async (_world, call) => {
        expect(await call("start_game")).toMatchObject({
          error: true,
          value: { error: "living-only" },
        });
        const replay = async (attempts: string[]) => {
          const start = await call("play_start");
          expect(start).toMatchObject({
            error: false,
            value: { time: { moves: "play" }, look: { place: { id: "beacon.hall" } } },
          });
          const { token } = start.value;
          const act = (action: object) => call("play_act", { token, action });
          if (route === "gallery")
            expect(await call("play_look", { token })).toMatchObject({ error: false });
          for (const text of attempts) {
            expect(await act({ kind: "attempt", text })).toMatchObject({
              value: { outcome: { status: "refused", code: "unavailable" } },
            });
          }
          if (route === "hammer")
            expect(
              await act({ kind: "carry", act: "pickup", thingId: "beacon.hammer" }),
            ).toMatchObject({ error: false, value: { outcome: { status: "committed" } } });
          expect(await act({ kind: "go", exit: "north" })).toMatchObject({
            error: false,
            value: { look: { place: { id: "beacon.gallery" } }, outcome: { status: "committed" } },
          });
          if (route !== "gallery")
            expect(await act({ kind: "go", exit: "up" })).toMatchObject({
              error: false,
              value: { look: { place: { id: "beacon.tower" } }, outcome: { status: "committed" } },
            });
          expect(await call("play_games", { token })).toMatchObject({
            error: false,
            value: {
              ended: [
                { ending: route, players: [{ result: "win", score: route === "gallery" ? 1 : 2 }] },
              ],
            },
          });
        };
        await replay([]);
        if (route === "gallery")
          await replay(["Juggle the lighthouse.", "Sing to the tide.", "Count the gulls aloud."]);
      });
    });
  }
});
