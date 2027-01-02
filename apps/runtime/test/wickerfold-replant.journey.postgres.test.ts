// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: Over /mcp a Wickerfold guest and the helper they allow clear, replant from seed and refill
//  an open plot's can, and the holder reads who did it, the same after a restart
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { writeQuietWickerfold } from "../../../packages/simulator/test/fixtures/quiet-wickerfold.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { visitor } from "./guest-shared-world.js";
import { advanceWickerfold, type Call, HOUR, STILE, serving } from "./wickerfold-world.js";

type Plot = {
  plot: { water: number; food: number; seeds: number; fallow: boolean; crop: { stage: string } };
  sources: { id: string; water: number }[];
  report: { lines: string[] };
};

it("lets Wickerfold guests clear, replant from seed and refill in a live world, the same after a restart", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-replant-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workerScript = bundleLocalWorker(directory);
  // Growers with no working day, so only what the test sends happens.
  const pack = writeQuietWickerfold(path.join(directory, "pack"));
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, await pack, path.join(directory, "games"));
    const done = (text: string) => ({
      status: "committed",
      changeNumber: expect.any(String),
      revision: expect.any(String),
      placeId: "wick.village",
      text,
    });
    const commons = async (call: Call, token: string, args: Record<string, unknown>) =>
      (await call("action", { token, plotId: STILE, ...args })).value.outcome;
    const read = async (call: Call, token: string) =>
      (await call("plot", { token, plotId: STILE })).value as Plot;
    const holds = ({ sources }: Plot, id: string) =>
      sources.find((source) => source.id === id)!.water;

    const before = await serve("provision", async (world, call) => {
      const advance = advanceWickerfold(world);
      const a = (await call("play_join")).value;
      const b = (await call("play_join")).value;
      const act = (guest: { token: string }, kind: string, args = {}) =>
        commons(call, guest.token, { kind, ...args });
      expect(await act(a, "plot-claim")).toEqual(done("You claimed the Stile bed."));

      // The can starts full; watered down, it fills from the well by what it lacks.
      const fill = { sourceObjectId: "wick.well" };
      expect(await act(a, "plot-fill", fill)).toEqual({
        status: "refused",
        code: "full",
        reason:
          "The Stile bed watering can at The Stile bed, an open quickcress plot on the green is already full.",
      });
      expect(await act(a, "plot-water", { quantity: 4 })).toEqual(
        done("You watered the Stile bed with 4 water."),
      );
      const poured = await read(call, a.token);
      expect(await act(b, "plot-fill", fill)).toMatchObject({ code: "not-allowed" });
      expect(await act(a, "plot-fill", fill)).toEqual(
        done("You added 4 water to the watering can for the Stile bed."),
      );
      const filled = await read(call, a.token);
      expect([poured.plot.water, filled.plot.water]).toEqual([6, 10]);
      expect(holds(filled, "wick.well")).toBe(holds(poured, "wick.well") - 4);

      // A allows B to clear and plant, then goes quiet. B waits for the crop to be picked.
      const uses = ["clear", "plant"];
      expect(await act(a, "plot-allow", { personaId: b.personaId, uses })).toEqual(
        done(`You allowed ${visitor(b.personaId).name} to clear and plant the Stile bed.`),
      );
      await advance(6 * HOUR);
      expect(await act(a, "plot-water", { quantity: 4 })).toEqual(
        done("You watered the Stile bed with 4 water."),
      );
      expect(await act(b, "plot-clear")).toMatchObject({ code: "growing" });
      await advance(13 * HOUR);
      expect(await act(a, "plot-harvest", { quantity: 3 })).toEqual(
        done("You harvested 3 food and 3 seeds from the Stile bed."),
      );
      // One seed it started with, and one for each food.
      expect((await read(call, a.token)).plot).toMatchObject({ food: 3, seeds: 4 });
      expect(await act(b, "plot-plant")).toMatchObject({ code: "occupied" });
      expect(await act(b, "plot-clear")).toEqual(done("You cleared the Stile bed."));
      expect((await read(call, a.token)).plot).toMatchObject({ seeds: 4, fallow: true });
      expect(await act(b, "plot-plant")).toEqual(done("You planted 1 seed in the Stile bed."));
      const back = await read(call, a.token);
      expect(back.plot).toMatchObject({ seeds: 3, fallow: false, crop: { stage: "seed" } });
      const guestB = visitor(b.personaId).name;
      expect(back.report.lines.slice(-2)).toEqual([
        `Day 1 13:00 ${guestB} cleared the Stile bed.`,
        `Day 1 13:00 ${guestB} planted the Stile bed again.`,
      ]);

      return { token: a.token as string, plot: await read(call, a.token) };
    });

    // Rebuilt from its journal, the world holds the same plot, seed and well.
    const after = await serve("resume", async (_world, call) => read(call, before.token));
    expect(after).toEqual(before.plot);
  });
});
