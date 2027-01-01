// test-tier: 1
// test-seconds: 30
// test-claim: Sequential guest acts share one journal load across single, multi-place and ordered play.
// test-reason: Counts actual PostgreSQL messages from the local Worker serving guest tools.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { startWorld } from "./guest-shared-world.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it.for(["single", "several", "ordered"])(
  "loads once across speech, moves and refusals in %s",
  async (layout, { onTestFinished }) => {
    const work = await mkdtemp(join(tmpdir(), "place-memory-"));
    onTestFinished(() => rm(work, { recursive: true, force: true }));
    const worker = bundleLocalWorker(work);
    const trips: RoundTrip[] = [];

    await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
      const fixture: LocalDatabaseFixture = {
        ...source,
        withLoopbackTransport(operation, options) {
          return source.withLoopbackTransport(async (port) => {
            const proxy = await distantDatabase(port, { delayMs: 0, sent: wire(trips) });
            try {
              return await operation(proxy.port);
            } finally {
              await proxy.close();
            }
          }, options);
        },
      };

      const { call, close } = await startWorld(work, worker, true, undefined, {
        database: { fixture, mode: "provision", manualReactions: true },
        time: "play",
        modelsOff: true,
        steadyWeather: true,
        ...(layout === "several" && {
          behavior: {
            places: [
              {
                placeId: "beacon.below",
                spaces: ["beacon.gallery", "beacon.hall", "beacon.store"],
              },
              { placeId: "beacon.above", spaces: ["beacon.tower"] },
            ],
          },
        }),
        ...(layout === "ordered" && {
          policy: {
            games: [
              {
                id: "race",
                name: "Race",
                about: "Reach the tower.",
                players: { min: 1, max: 1 },
                start: { on: "players" },
                endings: [
                  {
                    id: "done",
                    name: "Done",
                    how: "Reach the tower.",
                    says: "Done.",
                    when: { is: "player-in", space: "beacon.tower" },
                    result: "win",
                  },
                ],
                turns: {
                  acts: ["move"],
                  pieces: ["beacon.hammer"],
                  leaveOnExit: false,
                  phases: [{ id: "walk", rule: "ordered", end: { count: 1 } }],
                },
              },
            ],
          },
        }),
      });
      try {
        trips.length = 0;
        const { token } = (await call("play_join", { name: "Rue" })).value;
        const act = async (action: object, status = "committed") => {
          const { value } = await call("play_act", { token, action });
          expect(value.outcome).toMatchObject({ status });
          return value.look.place.id;
        };
        if (layout === "ordered") await act({ kind: "game-start", game: "race" });
        // Naming a visitor across places takes the world lock in a lone transaction.
        // Its setup load predates that change. The first speech loads the joined place.
        const loads = () =>
          trips.filter(({ statement }) => statement.includes("AS aggregate")).length;
        expect(loads()).toBe(1);
        const joined = layout === "several" ? 2 : 1;
        expect((await call("play_look", { token })).value.look.place.id).toBe("beacon.hall");
        for (const text of ["Hello.", "Goodbye."]) {
          expect(await act({ kind: "say", text })).toBe("beacon.hall");
          expect(loads()).toBe(joined);
        }
        expect(await act({ kind: "go", exit: "north" })).toBe("beacon.gallery");
        expect(loads()).toBe(joined);
        expect(await act({ kind: "go", exit: "south" })).toBe("beacon.hall");
        expect(loads()).toBe(joined);
        for (const exit of ["missing", "nowhere"]) {
          expect(await act({ kind: "go", exit }, "refused")).toBe("beacon.hall");
          expect(loads()).toBe(joined);
        }
      } finally {
        await close();
      }
    });
  },
);
