// test-tier: 2
// test-seconds: 332
// test-claim: Place owners commit quiet and decision-bearing live and sleeping days through 12,800 residents within the inline budget.
// test-reason: Building and journaling a town at all three scales needs the nightly runner.

import { seedProjectionHash } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { createDeterministicIdSource, createWorldSchedules } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { CATCH_UP_BUDGET_MS, PostgreSqlCommandOwner } from "../src/world-commands.js";
import { openTown, packBirth, partitionOf, start as startWorld } from "./kept-world-fixture.js";
import { placeOwners, placesWorld, room } from "./places-fixture.js";
import { day, townWrites } from "./town-writes.js";
import { type DatabaseFixture, truthOf, withClient } from "./world-fixture.js";

const cases = [128, 1280, 12800].flatMap((size) =>
  (["quiet", "live", "sleep"] as const).map((load) => ({ size, load })),
);
it.each(cases)(
  "advances $size residents by place ($load)",
  async ({ size, load }) => {
    const quiet = load === "quiet";
    // Keep the original quiet curve. For simultaneous decisions, four full
    // 16-input transactions per place can span multiple chunks.
    const places = quiet ? (size === 128 ? 2 : size === 1280 ? 8 : 64) : size / 64;
    const world = await placesWorld({ places, quietTown: true });
    const original = world.birth.state;
    const start = original.simulationTime;
    const dueAt = start + (quiet ? 3n * day : day / 4n);
    const entities = Array.from({ length: size }, (_, i) => ({
      ...original.entities[i % places]!,
      objectId: decodeOpaqueId(`places.resident-${String(i).padStart(5, "0")}`, "ObjectId"),
    }));
    const entries = entities.map(({ objectId }) => ({
      ...original.lifecycle!.entries[0]!,
      objectId,
      householdId: objectId,
    }));
    const state = createWorldState({
      ...original,
      entities,
      lifecycle: { entries, households: entries.map((entry) => entry.householdId) },
      wellbeing: {
        entries: entities.map(({ objectId }) => ({ ...original.wellbeing!.entries[0]!, objectId })),
      },
    });
    const schedules = createWorldSchedules(
      state,
      world.behavior,
      createDeterministicIdSource({
        commandId: decodeOpaqueId(world.birth.genesisCommandId, "CommandId"),
        eventIndex: 0,
        randomStream: "genesis",
      }),
    ).map((decision) => ({ ...decision, dueAt, idempotencyKey: `${decision.id}:${dueAt}` }));
    expect(schedules).toHaveLength(size);
    const birth = {
      ...world.birth,
      state,
      schedules,
      expectedSeedProjectionHash: seedProjectionHash({ ...world.birth, state, schedules }),
    };
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      await openTown(fixture, 1);
      const sql = truthOf(fixture);
      await withClient(fixture.environment, async (client) => {
        const born = await startWorld(client, packBirth({ ...world, birth }), "town");
        const played = await partitionOf(fixture, world, born);
        const { scopeOf } = placeOwners(client, played, sql);
        const scopes = Array.from({ length: places }, (_, i) => scopeOf(room(i)));
        const forkBytes = async () =>
          Number(
            await sql(`SELECT
          pg_total_relation_size('clockgrove.fork_points') +
          pg_total_relation_size('clockgrove.fork_row_changes')`),
          );
        for (const mode of quiet ? ["live", "sleep"] : [load]) {
          const chunks: number[] = [];
          const initialBytes = await forkBytes();
          const first = performance.now();
          const advance = async (
            owner: PostgreSqlCommandOwner,
            scope: (typeof scopes)[number],
            offset: bigint,
          ) => {
            const throughMs = start + offset;
            let commands = 0;
            for (let step = 0; ; step++) {
              // Four decision batches and at most one final clock settlement.
              expect(step).toBeLessThan(5);
              const before = performance.now();
              let lastStart = before;
              let lastCommit = before;
              const result = await owner.advanceBy(scope, { throughMs }, undefined, () => {
                lastStart = lastCommit;
                lastCommit = performance.now();
              });
              const after = performance.now();
              chunks.push(after - before);
              const finalStep = lastCommit - lastStart;
              expect(after - before).toBeLessThanOrEqual(CATCH_UP_BUDGET_MS + finalStep);
              commands += result.commands.length;
              if (quiet) expect(result.complete).toBe(true);
              expect(result.commands.length).toBeGreaterThan(0);
              if (!result.complete) continue;
              expect(commands).toBe(!quiet && (offset === day / 2n || mode === "sleep") ? 5 : 1);
              expect(result.simulationTime).toBe(throughMs);
              return;
            }
          };
          for (const offset of mode === "live" ? [day / 2n, day] : [quiet ? 2n * day : day]) {
            // Places run side by side in a real town, each owner on a connection of its own. Two keep
            // this one process busy: a third only waits for it and runs out of its second. The quiet
            // town goes one at a time: it measures how long a single place takes.
            const waiting = scopes.values();
            await Promise.all(
              Array.from({ length: quiet ? 1 : 2 }, () =>
                withClient(fixture.environment, async (own) => {
                  const owner = new PostgreSqlCommandOwner(own);
                  for (const scope of waiting) await advance(owner, scope, offset);
                }),
              ),
            );
          }
          const elapsed = performance.now() - first;
          const end = start + (quiet && mode === "sleep" ? 2n * day : day);
          expect(
            await sql(`SELECT count(DISTINCT schedule_id) FROM clockgrove.partition_schedules
            WHERE kind='world.decision' AND status='pending' AND due_at=${quiet ? dueAt : dueAt + day}`),
          ).toBe(String(size));
          const byPlace: Record<string, string[]> = JSON.parse(
            await sql(
              `SELECT json_object_agg(space_id, types) FROM (
                SELECT space_id, json_agg(event_type ORDER BY event_type COLLATE "C") AS types
                FROM clockgrove.events WHERE simulation_time > ${end - day} AND simulation_time <= ${end}
                GROUP BY space_id
              ) AS writes`,
            ),
          );
          const events = Object.values(byPlace).flat();
          const residents = entities.map(({ objectId }) => objectId);
          const writes = await townWrites(sql, residents, end);
          const max = Math.max(...chunks);
          process.stdout.write(
            "town " +
              JSON.stringify({
                size,
                places,
                mode,
                quiet,
                chunks: chunks.length,
                elapsed,
                initialBytes,
                forkGrowthBytes: (await forkBytes()) - initialBytes,
                max,
                events: events.length,
                perResident: events.length / size,
                writes,
              }) +
              "\n",
          );
          const perPlace = [
            ...(quiet
              ? []
              : Array.from({ length: size / places }, () => [
                  "needs.changed",
                  "wellbeing.integrated",
                  "routine.selected",
                ]).flat()),
            "environment.phase-changed",
            "environment.phase-changed",
            "weather.transitioned",
            "time.advanced",
            ...(mode === "live" ? ["time.advanced"] : []),
          ];
          expect(byPlace).toEqual(
            Object.fromEntries(scopes.map(({ spaceId }) => [spaceId, perPlace.toSorted()])),
          );
          const physical = quiet ? 0 : 3;
          expect(writes.byResident).toEqual(
            Object.fromEntries(
              residents.map((id) => [id, { physical, cognitive: 0, episodes: 0, total: physical }]),
            ),
          );
          expect(writes.total).toBe(events.length);
          expect(writes.shared).toBe(places * (mode === "live" ? 5 : 4));
          if (quiet) expect(max).toBeLessThan(CATCH_UP_BUDGET_MS);
          expect(events.length).toBeLessThanOrEqual(size * (quiet ? 1 : 3.1));
          const census = await sql(`SELECT json_object_agg(space_id, residents) FROM (
            SELECT space_id, count(*) AS residents FROM clockgrove.partition_state_rows
            JOIN clockgrove.streams USING (tenant_id, timeline_id, partition_id)
            WHERE collection='thing' GROUP BY space_id
          ) AS population`);
          expect(JSON.parse(census)).toEqual(
            Object.fromEntries(scopes.map(({ spaceId }) => [spaceId, size / places])),
          );
        }
      });
    });
  },
  180_000,
);
