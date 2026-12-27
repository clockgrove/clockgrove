// test-tier: 2
// test-seconds: 41
// test-claim: Place owners commit quiet live and sleeping days through 12,800 residents within the inline budget.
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
import { type DatabaseFixture, truthOf, withClient } from "./world-fixture.js";

const day = 86_400_000n;
it.each([128, 1280, 12800])(
  "advances %i residents by place",
  async (size) => {
    const places = size / 64;
    const world = await placesWorld({ places, quietTown: true });
    const original = world.birth.state;
    const start = original.simulationTime;
    const dueAt = start + day / 4n;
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
        for (const mode of ["live", "sleep"] as const) {
          const owner = new PostgreSqlCommandOwner(client);
          const chunks: number[] = [];
          const first = performance.now();
          for (const offset of mode === "live" ? [day / 2n, day] : [2n * day]) {
            for (const scope of scopes) {
              const throughMs = start + offset;
              for (let step=0; ; step++) {
                expect(step).toBeLessThan(16);
                const before = performance.now();
                const result = await owner.advanceBy(scope, { throughMs }, undefined, undefined, 1);
                chunks.push(performance.now() - before);
                if (!result.complete) continue;
                expect(result.simulationTime).toBe(throughMs);
                break;
              }
            }
          }
          const elapsed = performance.now() - first;
          const end = start + (mode === "live" ? day : 2n * day);
          expect(await sql(`SELECT count(DISTINCT schedule_id) FROM clockgrove.partition_schedules
            WHERE kind='world.decision' AND status='pending' AND due_at=${end + day / 4n}`)).toBe(String(size));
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
          const max = Math.max(...chunks);
          process.stdout.write(
            "town " +
              JSON.stringify({
                size,
                places,
                mode,
                elapsed,
                max,
                events: events.length,
                perResident: events.length / size,
              }) +
              "\n",
          );
          const perPlace = [
            ...Array(64).fill("needs.changed"),
            ...Array(64).fill("wellbeing.integrated"),
            ...(mode==="live" ? Array(64).fill("routine.selected") : []),
            "environment.phase-changed",
            "environment.phase-changed",
            "weather.transitioned",
            "time.advanced",
            ...(mode === "live" ? ["time.advanced"] : []),
          ];
          expect(byPlace).toEqual(
            Object.fromEntries(scopes.map(({ spaceId }) => [spaceId, perPlace.toSorted()])),
          );
          expect(max).toBeLessThan(CATCH_UP_BUDGET_MS);
          expect(events.length).toBeLessThanOrEqual(size * (mode==="live"? 3.1:2.1));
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
