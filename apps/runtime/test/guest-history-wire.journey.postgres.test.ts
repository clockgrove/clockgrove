// test-tier: 1
// test-seconds: 20
// test-claim: Notebook and recap trips stay flat across places and worlds.
// test-reason: Real Worker admission and database protocol messages determine sequential trips.
import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { adminSql } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";
import { visitUpperPlace } from "./guest-wire-crossings.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it("bounds notebook and recap trips", async ({ onTestFinished }) => {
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
        notebook: true,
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
      const play = async (name: string, args: Record<string, unknown>) => {
        const result = await call(name, args);
        expect(result.error, result.value.error).toBe(false);
        return result.value;
      };
      const host = await play("play_start", { name: "Fern", entry: "invited" });
      const initial = host.world;
      let { token } = await play("play_join", { name: "Ada", invitation: host.invitation });
      const words: string[] = [];
      const measure = async (read: () => Promise<void>) => {
        // Match the 500 ms quiet-wire boundary of the other guest wire tests.
        for (let seen = -1; seen !== statements.length; await setTimeout(500))
          seen = statements.length;
        trips = statements.length = 0;
        await read();
        expect(trips).toBeGreaterThan(0);
        return trips;
      };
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
        const spoken: string[] = [];
        for (let n = 0; n < places; n++) {
          const text = "I count " + (words.length + 1) + " bells.";
          const answer = await play("play_act", {
            token: host.token,
            action: { kind: "say", text },
          });
          expect(answer.outcome.status).toBe("committed");
          words.push(text);
          spoken.push(text);
        }
        const look = await play("play_look", { token });
        expect(look.look.place.id).toBe("beacon.hall");
        expect(
          await adminSql(
            guest!.environment,
            `SELECT count(DISTINCT partition_id)
          FROM clockgrove.journal_events WHERE world_id='${initial.worldId}'
            AND event_type='VisitorTransition'`,
          ),
        ).toBe(String(places));
        const counts = [];
        for (const name of ["play_recap", "play_notebook"]) {
          counts.push(
            await measure(async () => {
              const result = await play(name, { token });
              if (name === "play_recap") {
                expect(result.look.place.id).toBe("beacon.hall");
                expect(
                  result.latest.flatMap(
                    (row: { speech?: { text: string } }) => row.speech?.text ?? [],
                  ),
                ).toEqual(words);
              } else
                expect(result.entries.flatMap((row: { said?: string }) => row.said ?? [])).toEqual(
                  spoken,
                );
              expect(result.may.act).toContainEqual({ kind: "wait" });
            }),
          );
        }
        return counts;
      };
      const here = await report(1);
      await visitUpperPlace(guest!.environment, initial.worldId, act);
      const there = await report(2);
      there.forEach((count, i) => expect(count).toBeLessThanOrEqual(here[i]!));

      // Reproduce a concurrent cursor advancement once per read. Sequences
      // survive rollback, so success requires a fresh transaction.
      await adminSql(
        guest!.environment,
        `
        CREATE SEQUENCE cursor_attempt;
        CREATE FUNCTION race_cursor() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN
          IF nextval('cursor_attempt') % 2 = 1 THEN RAISE SQLSTATE '40001'; END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER race_cursor BEFORE INSERT ON clockgrove.member_feed_cursors
          FOR EACH ROW EXECUTE FUNCTION race_cursor()`,
      );
      for (const name of ["play_recap", "play_notebook", "play_join"]) {
        const answer = await play(name, { token });
        expect(answer.may.act).toContainEqual({ kind: "wait" });
      }
      expect(await adminSql(guest!.environment, "SELECT last_value FROM cursor_attempt")).toBe("6");
    } finally {
      await close();
    }
  });
});
