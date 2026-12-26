// test-tier: 0
// test-seconds: 25
// test-claim: In a live Wickerfold a guest's untended plot warns them, lapses in sight of the guest
//  beside it who then claims it, a grower's lapses alike, and a restart rebuilds the same plot
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { writeQuietWickerfold } from "../../../packages/simulator/test/fixtures/quiet-wickerfold.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { type Call, HOUR, STILE, serving } from "./wickerfold-world.js";

const DAY = 24 * HOUR;

it("lets one visitor claim the Wickerfold plot another left to lapse", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-lapse-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workerScript = bundleLocalWorker(directory);
  // Its growers have no working day here, so one leaves a plot untended too.
  const pack = writeQuietWickerfold(path.join(directory, "pack"));
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, await pack, path.join(directory, "games"));
    const act = async (call: Call, token: string, kind: string, args = {}) =>
      (await call("shared_commons", { token, kind, plotId: STILE, ...args })).value.outcome;
    const read = async (call: Call, token: string, args = {}) =>
      (await call("shared_plot", { token, ...args })).value;

    const before = await serve("provision", async (world, call) => {
      const advance = async (throughMs: number) => {
        const response = await fetch(world.clock.advance, {
          method: "POST",
          headers: {
            authorization: `Bearer ${world.owner.credential}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ...world.scope, throughMs }),
        });
        expect(await response.json()).toMatchObject({ complete: true });
      };
      const a = (await call("shared_join")).value;
      const b = (await call("shared_join")).value;
      expect(await act(call, a.token, "plot-claim")).toMatchObject({ status: "committed" });
      expect(await act(call, b.token, "plot-claim")).toMatchObject({ code: "held" });

      // Watering on day 2 tends the claim, so it lapses 35 days after that.
      await advance(DAY);
      expect(await act(call, a.token, "plot-water", { quantity: 1 })).toMatchObject({
        status: "committed",
      });
      await advance(29 * DAY - HOUR);
      const quiet = await read(call, a.token);
      expect(quiet.plot.claim).toMatchObject({ lapsesAt: String(36 * DAY) });
      expect(quiet.report.lines.join()).not.toContain("lapses");
      // A world whose pack lapses claims offers news of it.
      expect((await call("news", { token: a.token })).value.offered).toContainEqual({
        kind: "claim",
        description: "A place you claimed is about to lapse.",
        staleAfterHours: 24,
      });
      await advance(29 * DAY);
      expect((await read(call, a.token)).report.lines.at(-1)).toBe(
        "The claim on the Stile bed lapses at Day 37 00:00 unless it is tended.",
      );
      expect(await act(call, b.token, "plot-claim")).toMatchObject({ code: "held" });
      await call("shared_look", { token: b.token });

      await advance(36 * DAY + HOUR);
      expect(await read(call, a.token)).toMatchObject({ plot: null });
      const lapse = "Nobody tended the Stile bed, and the claim on it has lapsed.";
      expect((await call("shared_look", { token: b.token })).value.perceived).toContain(lapse);
      expect(await act(call, a.token, "plot-water", { quantity: 1 })).toMatchObject({
        code: "not-allowed",
      });
      expect(await act(call, b.token, "plot-claim")).toMatchObject({ status: "committed" });

      const plot = await read(call, b.token, { since: String(2 * DAY) });
      expect(plot.plot).toMatchObject({
        holder: { id: b.personaId },
        crop: { stage: "seed", food: 0 },
        claim: { lapsesAt: String(71 * DAY + HOUR) },
      });
      expect(plot.report.lines.slice(-2)).toEqual([
        "Day 37 00:00 The claim on the Stile bed lapsed; it was last tended on Day 2 00:00. Its crop began again.",
        "Day 37 01:00 You claimed the Stile bed.",
      ]);
      return { token: b.token as string, plot };
    });

    // Rebuilt from its journal, the world has the same holder, crop and deadline.
    const after = await serve("resume", (_world, call) =>
      read(call, before.token, { since: String(2 * DAY) }),
    );
    expect(after).toEqual(before.plot);
  });
});
