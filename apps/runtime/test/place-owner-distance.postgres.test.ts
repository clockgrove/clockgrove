// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 26
// test-claim: With its database about 33 ms away each way, a place's owner steps work just fallen
//   due on the place's memory, starts no catch-up Workflow for it and refuses no act, and a place
//   left asleep catches up through its Workflow on that memory
import type { RuntimeMetricPoint } from "@clockgrove/application";
import { describe, expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import {
  AutonomousScenarioDriver,
  configureAutonomousOwner,
} from "./world-owner/autonomous-parity.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

// Issue 1968, decision of 2026-12-23 21:00: with the database about 33 ms away each way (staging's
// owner measures 46 to 75 ms a round trip), an alarm's first transaction spent its 250 ms start
// budget, it started a catch-up Workflow for work only just fallen due, and that Workflow threw the
// place's memory away. Without the delay the fault does not show.

const FILE = "apps/runtime/test/place-owner-distance.postgres.test.ts";
const DELAY_MS = 33;
/** The delay the owner's connection has now: none while the world is set up. */
const distance = { delayMs: 0 };
const OPEN = "SELECT count(*) FROM clockgrove.partition_states WHERE catch_up_run_id IS NOT NULL";

describe("a place's owner far from its database", () => {
  it.skipIf(isNativeWorldOwnerChild())(
    "owns a finite native runtime and disposable PostgreSQL",
    async () => {
      await runNativeWorldOwnerProcess(FILE);
    },
    210_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    "steps work just fallen due on the place's memory with no catch-up Workflow and no act refused, and catches a place left asleep up through its Workflow on that memory",
    async () => {
      await withNativeWorldOwner(
        async (owner) => {
          const query = new URLSearchParams(owner.scope).toString();
          const memory = async () =>
            (await owner.request(`/scene/place-memory?${query}`, null)).body as {
              loads: number;
              batches: string[][];
            };
          const points: RuntimeMetricPoint[] = [];
          const metrics = async () => {
            points.push(
              ...((await owner.request("/owner-metrics", { scope: owner.scope }))
                .body as RuntimeMetricPoint[]),
            );
            return points;
          };
          const named = (name: string, label?: string) =>
            points.filter((point) => point.name === name && (label ?? point.label) === point.label);
          const acts = new Set<string>();
          const act = async (key: string) => {
            const command = {
              ...advanceCommand(owner.world, key, 0n, null),
              type: "world.weather.set",
              payload: { schemaVersion: 2, rainIntensity: 1000 + acts.size * 100 },
            };
            acts.add(command.commandId);
            const { status, body } = await owner.submit(command);
            // A refusal shows its answer: `world_catching_up` is what the distance caused.
            return status === 200 ? status : JSON.stringify({ status, body });
          };
          const due = (batches: string[][]) => batches.flat().filter((id) => !acts.has(id));
          const alarm = async () =>
            expect((await owner.request("/advance-clock", owner.scope)).status).toBe(200);

          // A running clock whose characters react to each act at its own time. The place's memory
          // loads before the database moves away; the alarm keeps the production start budget, which
          // the distance spends before its first attempt.
          await new AutonomousScenarioDriver(owner, "restart", Promise.resolve()).start();
          let wall = 1_000_000_000n;
          await configureAutonomousOwner(owner, wall, 4, false, true, true);
          expect(await act("distant-loads")).toBe(200);
          let stepped = due((await memory()).batches).length;

          // Two callers at once, each finding the reactions the acts before it left due at their own
          // time, then the alarm, which finds the last of them due.
          distance.delayMs = DELAY_MS;
          expect(await Promise.all([act("distant-0"), act("distant-1")])).toEqual([200, 200]);
          await alarm();
          stepped += due((await memory()).batches).length;
          // The due work went into the place's batches, no catch-up Workflow started, and the place
          // was read once.
          expect(stepped).toBeGreaterThan(0);
          expect(await owner.sql(OPEN)).toBe("0");
          await metrics();
          expect(named("alarm_batch_ms", "catch-up")).toEqual([]);
          expect(named("catch_up_starts")).toEqual([]);
          expect(named("catch_up_step_ms")).toEqual([]);
          expect((await memory()).loads).toBe(1);

          // Three minutes asleep: really behind (`CATCH_UP_BEHIND_MS`). The alarm's one attempt
          // leaves work for the Workflow, whose step runs on the place's memory and keeps it.
          distance.delayMs = 0;
          wall += 180_000n;
          await configureAutonomousOwner(owner, wall, 1, false, true, true);
          await alarm();
          await metrics();
          expect(named("alarm_batch_ms", "catch-up")).toHaveLength(1);
          await configureAutonomousOwner(owner, wall, 4, false, true, false);
          await waitForOwnerSql(owner.sql, OPEN, "0", 60_000);
          await expect
            .poll(
              async () => {
                await metrics();
                return named("catch_up_step_ms", "complete").length;
              },
              { timeout: 30_000, interval: 200 },
            )
            .toBe(1);
          expect(named("catch_up_step_ms", "failed")).toEqual([]);
          expect(named("catch_up_starts")).toHaveLength(1);
          expect(due((await memory()).batches).length).toBeGreaterThan(0);
          expect(await owner.sql(OPEN)).toBe("0");
          expect((await memory()).loads).toBe(1);
        },
        { databaseDelay: distance },
      );
    },
    120_000,
  );
});
