// test-tier: 1
// test-seconds: 20
// test-claim: Visitor away and world list trips stay flat across places and worlds.
// test-reason: Real Worker admission and database protocol messages determine sequential trips.
import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { adminSql } from "./admin-sql.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";
import { visitUpperPlace } from "./guest-wire-crossings.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it("bounds away and world list trips", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  let trips = 0;
  const statements: RoundTrip[] = [];
  await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
    const fixture: LocalDatabaseFixture = {
      ...source,
      withLoopbackTransport(operation, options) {
        return source.withLoopbackTransport(async (port) => {
          const proxy = await distantDatabase(port, {
            delayMs: 0,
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
    const {
      world,
      call,
      close,
      fixture: guest,
    } = await start("reads", true, undefined, {
      database: { fixture, mode: "provision" },
      time: "play",
      steadyWeather: true,
      modelsOff: true,
      behavior: {
        places: [
          { placeId: "beacon.below", spaces: ["beacon.gallery", "beacon.hall"] },
          { placeId: "beacon.above", spaces: ["beacon.store", "beacon.tower"] },
        ],
      },
      policy: ({ spaces }) => ({
        livingOnly: true,
        spaces: spaces.map(({ denyEntry, dark, ...room }) => ({
          ...room,
          exits:
            room.id === "beacon.hall"
              ? [
                  { name: "north", to: "beacon.store" },
                  { name: "east", to: "beacon.gallery" },
                ]
              : [{ name: "south", to: "beacon.hall" }],
        })),
      }),
    });
    try {
      await adminSql(
        guest!.environment,
        "UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=2",
      );
      const play = async (name: string, args: Record<string, unknown>) => {
        const result = await call(name, args);
        expect(result.error, result.value.error).toBe(false);
        return result.value;
      };
      let { token } = await play("play_start", { name: "Ada", entry: "one" });
      const measure = async (read: () => Promise<void>) => {
        // Match the 500 ms quiet-wire boundary of the other guest wire tests.
        for (let seen = -1; seen !== statements.length; await setTimeout(500))
          seen = statements.length;
        trips = statements.length = 0;
        await read();
        expect(trips).toBeGreaterThan(0);
        return trips;
      };
      const list = (count: number) =>
        measure(async () => {
          const { worlds } = await play("play_worlds", { token });
          expect(worlds).toHaveLength(count);
          for (const item of worlds) expect(item.people).toEqual(["Keeper"]);
        });
      const away = async () => {
        const scope = await guestScope(world.origin, token);
        return measure(async () => {
          const response = await poster(world.origin)(
            "/v1/runtime/visitors/away",
            { version: 1, ...scope },
            token,
          );
          expect(response.ok).toBe(true);
          expect(await response.json()).toMatchObject({ away: null });
        });
      };
      const one = await list(1);
      const next = await play("play_start", { token, entry: "one" });
      token = next.token;
      const two = await list(2);
      const act = async (action: Record<string, string>) => {
        const moved = await play("play_act", { token, action });
        expect(moved.outcome.status).toBe("committed");
        token = moved.token ?? token;
        return moved.outcome;
      };
      // Compare from the same warm place after the same local walk. A crossing
      // alone leaves the owner needing a clock check on the next read.
      const report = async (places: number) => {
        await act({ kind: "go", exit: "east" });
        await act({ kind: "go", exit: "south" });
        const look = await play("play_look", { token });
        expect(look.look.place.id).toBe("beacon.hall");
        expect(
          await adminSql(
            guest!.environment,
            `SELECT count(DISTINCT partition_id)
          FROM clockgrove.journal_events WHERE world_id='${next.world.worldId}'
            AND event_type='VisitorTransition'`,
          ),
        ).toBe(String(places));
        return away();
      };
      const here = await report(1);
      await visitUpperPlace(guest!.environment, next.world.worldId, act);
      const there = await report(2);
      expect(there).toBeLessThanOrEqual(here);
      expect(two).toBeLessThanOrEqual(one);
    } finally {
      await close();
    }
  });
});
