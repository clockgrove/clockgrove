// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 16.5
// test-claim: Wickerfold guests find, claim, water, share, harvest and plant again an open plot;
//   its holder reads on return what happened, the same after a restart.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { writeQuietWickerfold } from "../../../packages/simulator/test/fixtures/quiet-wickerfold.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import {
  bundleLocalWorker,
  type LocalDatabaseFixture,
  type LocalWorldReady,
  runLocalWorld,
} from "../local/world.js";
import { eventClient, visitor } from "./guest-shared-world.js";
import { playerRequest, playerValue } from "./player-request.js";

import { advanceWickerfold } from "./wickerfold-world.js";

const STILE = "wick.plot-green-1";
const HOUR = 3_600_000;

it("lets Wickerfold guests find, claim, water, share and plant again an open plot, and tells the holder on return what happened, the same after a restart", {
  timeout: 240_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-visitors-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workerScript = bundleLocalWorker(directory);
  // Growers with no working day, so only what the guests do happens.
  const pack = writeQuietWickerfold(path.join(directory, "pack"));
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    /** Serves Wickerfold on `fixture` for `play`, then stops it; its guests' games stay on disk. */
    const serve = async <T>(
      mode: "provision" | "resume",
      play: (world: LocalWorldReady, call: Call) => Promise<T>,
    ) => {
      const stop = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<LocalWorldReady>();
      const running = runLocalWorld(
        {
          database: { fixture, mode },
          workerScript,
          pack: await pack,
          guestDirectory: path.join(directory, "games"),
          refereeScript: {},
          reuseSessions: true,
          port: 0,
          sessionMs: 5 * 60_000,
        },
        ready.resolve,
        stop.promise,
        "",
      );
      const { client } = eventClient("guest");
      try {
        const world = await Promise.race([
          ready.promise,
          running.then(() => {
            throw new Error("Stopped before ready");
          }),
        ]);
        await client.connect(new StreamableHTTPClientTransport(new URL(`${world.origin}/mcp`)));
        const call: Call = async (name, args = {}) => {
          const result = await client.callTool(playerRequest(name, args));
          const { text } = (result.content as { text: string }[])[0]!;
          return { error: result.isError === true, value: playerValue(name, text) };
        };
        return await play(world, call);
      } finally {
        await client.close();
        stop.resolve();
        await running;
      }
    };

    const before = await serve("provision", async (world, call) => {
      const advance = advanceWickerfold(world);
      const commons = async (token: string, args: Record<string, unknown>) =>
        (await call("action", { token, ...args })).value.outcome;
      const done = (text: string) => ({
        status: "committed",
        changeNumber: expect.any(String),
        revision: expect.any(String),
        placeId: "wick.village",
        text,
      });
      const a = (await call("play_join")).value;
      const b = (await call("play_join")).value;
      expect(a.look.place.id).toBe("wick.village");
      // A guest with no plot finds the open plots' ids to claim.
      const open = (await call("plot", { token: a.token })).value;
      expect(open.plot).toBeNull();
      expect(open.open).toHaveLength(4);
      expect(open.open[0]).toEqual({
        id: STILE,
        name: "The Stile bed, an open quickcress plot on the green",
        placeId: "wick.village",
        free: true,
      });

      expect(await commons(a.token, { kind: "plot-claim", plotId: STILE })).toEqual(
        done("You claimed the Stile bed."),
      );
      expect(await commons(b.token, { kind: "plot-claim", plotId: STILE })).toEqual({
        status: "refused",
        code: "held",
        reason: `The Stile bed, an open quickcress plot on the green already has a holder. Guest ${a.personaId.slice(14, 20)} claims the Stile bed.`,
      });
      expect(
        await commons(a.token, { kind: "plot-water", plotId: "wick.plot-bettany", quantity: 1 }),
      ).toEqual({
        status: "refused",
        code: "not-open",
        reason: "Bettany's quickcress plot on Lantern Lane belongs to a grower.",
      });
      expect(await commons(a.token, { kind: "plot-water", plotId: STILE, quantity: 4 })).toEqual(
        done("You watered the Stile bed with 4 water."),
      );
      expect(
        await commons(a.token, {
          kind: "plot-allow",
          plotId: STILE,
          personaId: b.personaId,
          uses: ["water", "harvest"],
        }),
      ).toEqual(
        done(`You allowed ${visitor(b.personaId).name} to harvest and water the Stile bed.`),
      );

      // A goes quiet. At first light B waters the bed again; it ripens by noon.
      await advance(6 * HOUR);
      expect(await commons(b.token, { kind: "plot-water", plotId: STILE, quantity: 4 })).toEqual(
        done("You watered the Stile bed with 4 water."),
      );
      await advance(13 * HOUR);
      const c = (await call("play_join")).value;
      expect(await commons(c.token, { kind: "plot-harvest", plotId: STILE, quantity: 3 })).toEqual({
        status: "refused",
        code: "not-allowed",
        reason:
          "The Stile bed, an open quickcress plot on the green is held by someone who has not allowed you to harvest it.",
      });
      expect(await commons(b.token, { kind: "plot-harvest", plotId: STILE, quantity: 3 })).toEqual(
        done("You harvested 3 food and 3 seeds from the Stile bed."),
      );
      expect((await call("plot", { token: c.token, plotId: STILE })).value).toEqual({
        ok: false,
        status: 409,
        error: "not-yours",
        reason: "You neither hold that plot nor help on it.",
      });
      expect((await call("plot", { token: c.token })).value.open[0]).toMatchObject({
        id: STILE,
        free: false,
      });

      // A returns.
      const back = (await call("play_join", { token: a.token })).value;
      expect(back.personaId).toBe(a.personaId);
      const guestB = visitor(b.personaId).name;
      const plot = (await call("plot", { token: a.token })).value;
      expect(plot).toEqual({
        plot: {
          id: STILE,
          name: "The Stile bed, an open quickcress plot on the green",
          holder: { id: a.personaId, name: visitor(a.personaId).name },
          helpers: [{ id: b.personaId, name: guestB, uses: ["harvest", "water"] }],
          crop: { id: "wick.crop-green-1", stage: "ripe", food: 0, wetness: 3301 },
          water: 2,
          food: 3,
          seeds: 4,
          fallow: false,
          // 35 days after the helper's harvest, the last act to tend it.
          claim: { lapsesAt: String(13 * HOUR + 35 * 24 * HOUR), tending: expect.any(Array) },
        },
        sources: [
          { id: "wick.barrel-lane", name: expect.any(String), water: expect.any(Number) },
          { id: "wick.barrel-row", name: expect.any(String), water: expect.any(Number) },
          { id: "wick.well", name: expect.any(String), water: expect.any(Number) },
        ],
        report: {
          since: "100000",
          lines: [
            `Day 1 06:00 ${guestB} watered the Stile bed with 4 water.`,
            "Day 1 08:00 the Stile bed reached sprout.",
            "Day 1 12:00 the Stile bed ripened, yielding 3 food.",
            `Day 1 13:00 ${guestB} moved 3 food from the Stile bed to the Stile bed basket.`,
            `Day 1 13:00 ${guestB} gathered 3 seed from the Stile bed.`,
          ],
        },
        offers: [],
      });
      // B helps on the bed, so may read it too, as the one who watered and harvested it.
      const helped = (await call("plot", { token: b.token, plotId: STILE })).value;
      expect(helped.plot).toEqual(plot.plot);
      expect(helped.report.lines).toEqual([
        "Day 1 06:00 You watered the Stile bed with 4 water.",
        "Day 1 08:00 the Stile bed reached sprout.",
        "Day 1 12:00 the Stile bed ripened, yielding 3 food.",
        "Day 1 13:00 You moved 3 food from the Stile bed to the Stile bed basket.",
        "Day 1 13:00 You gathered 3 seed from the Stile bed.",
      ]);

      // The ripe bed is spent once harvested: A clears it and plants it again.
      expect(await commons(b.token, { kind: "plot-plant", plotId: STILE })).toMatchObject({
        code: "not-allowed",
      });
      expect(await commons(a.token, { kind: "plot-clear", plotId: STILE })).toEqual(
        done("You cleared the Stile bed."),
      );
      expect(await commons(a.token, { kind: "plot-plant", plotId: STILE })).toEqual(
        done("You planted 1 seed in the Stile bed."),
      );
      expect(await commons(a.token, { kind: "plot-plant", plotId: STILE })).toMatchObject({
        code: "occupied",
      });
      const planted = (await call("plot", { token: a.token })).value;
      expect(planted.report.lines.slice(5)).toEqual([
        "Day 1 13:00 You cleared the Stile bed.",
        "Day 1 13:00 You planted the Stile bed again.",
      ]);
      return { token: a.token, plot: planted };
    });

    // Restarted on the same database, the world answers A with the same plot and report.
    const after = await serve(
      "resume",
      async (_world, call) => (await call("plot", { token: before.token })).value,
    );
    expect(after).toEqual(before.plot);
  });
});

type Call = (
  name: string,
  args?: Record<string, unknown>,
) => Promise<{ error: boolean; value: any }>;
