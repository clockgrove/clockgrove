// test-tier: 1
// test-seconds: 20
// test-claim: Warm visitor map, hint, games and plot cost at most a look on the PostgreSQL wire.
// test-reason: Real Worker admission and database protocol messages determine sequential trips.
import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it("bounds warm visitor questions by looking", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  let trips = 0;
  const statements: RoundTrip[] = [];
  let measuring = false;
  await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
    const fixture: LocalDatabaseFixture = {
      ...source,
      withLoopbackTransport(operation, options) {
        return source.withLoopbackTransport(async (port) => {
          const proxy = await distantDatabase(port, {
            delayMs: 20,
            distant: () => measuring,
            sent: wire([], () => trips++, statements),
          });
          try {
            return await operation(proxy.port);
          } finally {
            await proxy.close();
          }
        }, options);
      },
    };
    const { world, call, close } = await start("reads", true, undefined, {
      database: { fixture, mode: "provision", manualReactions: true },
      time: "play",
    });
    try {
      const { token } = (await call("play_join")).value;
      const scope = await guestScope(world.origin, token);
      const post = poster(world.origin);
      await call("play_look", { token });
      measuring = true;

      let look = 0;
      for (const name of ["look", "map", "games", "plot", "hint"]) {
        // Use the same quiet wire boundary as private-start-wire.
        for (let seen = -1; seen !== statements.length; await setTimeout(500))
          seen = statements.length;
        trips = statements.length = 0;
        if (name === "look") {
          const reply = await call("play_look", { token });
          expect(reply.value.look.place.id).toBe("beacon.hall");
          look = trips;
          expect(look).toBe(2);
          continue;
        }
        const response = await post(
          "/v1/runtime/visitors/" + name,
          name === "plot"
            ? { scope: { version: 1, ...scope } }
            : { version: 1, ...scope, ...(name === "hint" && { backTo: "beacon.hall" }) },
          token,
        );
        const answer = await response.json();
        const expected: Record<string, unknown> = {
          map: { places: [{ spaceId: "beacon.hall" }] },
          games: { playing: [], ended: [], invitations: [], mayStart: [], over: null },
          plot: { ok: true, plot: null, open: [], growers: [], offers: [] },
          hint: {
            ok: true,
            hint: { backTo: "beacon.hall", exits: [], text: "You are already there." },
          },
        };
        expect(answer, name).toMatchObject(expected[name] as object);
        expect(trips).toBeGreaterThan(0);
        expect(response.status, name).toBe(200);
        expect(
          statements.filter(
            (s) =>
              s.statement.includes("clockgrove.visitor_authorized(") &&
              s.statement.includes("clockgrove.read_partition_rows("),
          ),
          name,
        ).toHaveLength(1);
        expect(
          statements.some((s) => s.statement.includes("clockgrove.check_caller(")),
          name,
        ).toBe(true);
        expect(
          statements.some((s) => s.statement.includes("clockgrove.mark_world_played(")),
          name,
        ).toBe(true);
        if (name === "hint")
          expect(statements.some((s) => s.statement.includes("clockgrove.record_hint("))).toBe(
            true,
          );
        expect.soft(trips, name).toBeLessThanOrEqual(look);
      }
    } finally {
      await close();
    }
  });
});
