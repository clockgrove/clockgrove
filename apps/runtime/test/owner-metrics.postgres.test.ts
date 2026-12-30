// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: Owner metrics record queued commands, late alarms continued by catch-up, catch-up
//   steps and rehydration, and a running place's due work from its acts and alarm steps on its
//   memory, read once, with every act that arrives during a client act's, alarm's or catch-up's write
//   in the next batch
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

const FILE = "apps/runtime/test/owner-metrics.postgres.test.ts";
const any = expect.any(Number);
/**
 * One world command's journal points, as `postgres-world-command.ts` records them; a kernel call's
 * events point counts the inputs it dispatched.
 */
const journal = (
  family: string,
  events: number,
  schedules: number,
  dispatches: number,
  ...inputs: number[]
) => [
  ["journal_latency_ms", family, any],
  ["lock_wait_ms", family, any],
  ["command_events_written", family, events, ...inputs],
  ["command_projection_rows_written", family, 1],
  ["command_schedules_written", family, schedules],
  ["command_dispatches_written", family, dispatches],
];
/** A batched act's points (`postgres-place-journal.ts`): one batch call, so no lock wait of its own. */
const batched = (family: string, events: number, schedules: number, dispatches: number) =>
  journal(family, events, schedules, dispatches).filter(([name]) => name !== "lock_wait_ms");
/** The points of one settled mailbox entry: wait, service and its resource counters. */
const settled = (
  kind: string,
  commands: number,
  advances: number,
  events: number,
  sql: number[],
) => [
  ["mailbox_wait_ms", kind, any],
  ["mailbox_service_ms", kind, any],
  ["activation_commands", kind, commands, advances],
  ["activation_journal_ms", kind, any, events],
  ["activation_db_transactions", kind, ...sql],
];

describe("native physical-owner runtime metrics (Wave 3 §20)", () => {
  it.skipIf(isNativeWorldOwnerChild())(
    "owns a finite native runtime and disposable PostgreSQL",
    async () => {
      // Sixteen acts sign in at once, beside the connections the owner keeps open for a second.
      await runNativeWorldOwnerProcess(FILE, undefined, { connections: 32 });
    },
    210_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    "records queued commands, a late alarm continued by catch-up, one catch-up step and a rehydration",
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const drain = async () =>
          (
            (await owner.request("/owner-metrics", { scope: owner.scope }))
              .body as RuntimeMetricPoint[]
          ).map(({ name, label, value, count }) =>
            count === undefined ? [name, label, value] : [name, label, value, count],
          );
        // Empty local storage; two clock commands; then the world, 1,100,000 ms behind, gets a late
        // alarm whose one-command batch hands the rest to catch-up. Its first step is held settled.
        await new AutonomousScenarioDriver(owner, "frequent-alarms", Promise.resolve()).start();
        await owner.request("/catch-up/configure", { scope: owner.scope, fault: "hold-result" });
        // `commandLimit` 1 bounds each batch and step to one command. The 250 ms start budget is off:
        // a step's clock starts before its mailbox wait, so on a loaded runner a step could spend
        // the budget waiting and be held having started no command (#459).
        await configureAutonomousOwner(owner, 1_001_100_000n, 1, true, true, false);
        await waitForOwnerSql(
          owner.sql,
          "SELECT count(*) FROM clockgrove.partition_states WHERE catch_up_run_id IS NOT NULL",
          "1",
          180_000,
        );
        await configureAutonomousOwner(owner, 1_001_100_000n, 1, false, true, false);
        await expect
          .poll(
            async () => (await owner.request("/catch-up/status", { scope: owner.scope })).body,
            {
              timeout: 30_000,
            },
          )
          .toMatchObject({ held: true });
        // Events per command in commit order, from PostgreSQL: policy, resume, alarm, catch-up step.
        const [policy, resume, alarm, step] = (
          await owner.sql(`SELECT string_agg(n::text, ',' ORDER BY first) FROM (SELECT count(*) n,
            min(journal_position) first FROM clockgrove.events
            WHERE command_id NOT LIKE 'trusted:world-provisioning:%' GROUP BY command_id) s`)
        )
          .split(",")
          .map(Number);
        // Transactions and statements are literal: the claim adds 4 and 20 to the first entry, one of them its
        // seat (issue 2072). The
        // clock commands go into the place's batches (issue 1968). Each act's entry counts the
        // place's load it starts (1 and 11) and the batch call it leads (1 and 1). Each
        // kernel transaction reads the partition's private cognition record as the world owner: one
        // SELECT between two transaction-local set_config calls, 3 statements (issue 483). The alarm's
        // and catch-up step's routine decisions read the scripted memory, so each writes one more
        // statement there: the decisions' private read records (issue 483, part 3).
        const drained = await drain();
        // The Workflow records its own start, beside the alarm that launched it, in either order.
        const started = ([name]: (typeof drained)[number]) => name === "catch_up_starts";
        expect(drained.filter(started)).toEqual([["catch_up_starts", "workflow", 1]]);
        const points = drained.filter((point) => !started(point));
        expect(points).toEqual([
          ["owner_initializations", "rehydrated", 1],
          ...batched("clock", policy!, 0, 0),
          ...settled("command", 0, 0, 0, [7, 32]),
          ...batched("clock", resume!, 0, 0),
          ...settled("command", 0, 0, 0, [1, 1]),
          ...settled("reconcile-alarm", 0, 0, 0, [1, 5]),
          ["alarm_lateness_ms", "planned", any],
          ["projection_lag_ms", "partition-state", 1_100_000, 1_100_000],
          // Each advance completes one decision schedule and puts its next: one input dispatched.
          ...journal("autonomous", alarm!, 2, 1, 1),
          ["alarm_batch_ms", "catch-up", any, 1],
          // Two of them ask, once for a town, whether this is a private world whose clock may rest.
          ...settled("alarm", 1, 1, alarm!, [14, 78]),
          ["projection_lag_ms", "partition-state", 1_040_000, 1_040_000],
          ...journal("autonomous", step!, 2, 1, 1),
          ["catch_up_step_ms", "continue", any, 1],
          ...settled("catch-up", 1, 1, step!, [11, 64]),
        ]);
        // Delivered after the wall time its plan mapped it to.
        expect(points.find(([name]) => name === "alarm_lateness_ms")?.[2]).toBeGreaterThanOrEqual(
          0,
        );

        // Local storage lost: a no-op initializes the new incarnation twice and a command claims the
        // clock owner, yet the incarnation records one rehydration.
        await owner.replace(true);
        await configureAutonomousOwner(owner, 1_001_100_000n, 1, false, true);
        const head = await owner.sql(
          `SELECT head_sequence FROM clockgrove.timeline_partitions WHERE space_id = '${owner.scope.spaceId}'`,
        );
        const noOp = await owner.request("/v1/runtime/no-op", {
          ...owner.scope,
          commandId: "metrics-noop",
          actionId: "metrics-noop",
          eventId: "metrics-noop",
          authorityDecisionId: "metrics-noop",
          routingEpoch: "1",
          authorityEpoch: "1",
          expectedProjectionRevision: head,
          issuedAt: "2026-10-01T00:00:00.000Z",
        });
        expect(noOp).toMatchObject({ status: 200, body: { disposition: "rehydrated" } });
        const pause = advanceCommand(owner.world, "metrics-pause", 0n, null);
        expect(
          (await owner.submit({ ...pause, type: "PauseWorld", payload: { schemaVersion: 1 } }))
            .status,
        ).toBe(200);
        // workerd evicts an owner idle for 10 seconds, as a native soak day's snapshot sweep can
        // leave it before the day's drain: the evicted incarnation's points still reach the drain.
        await owner.hibernateSpace();
        expect(await drain()).toEqual([
          ["owner_initializations", "rehydrated", 1],
          ...batched("clock", 1, 0, 0),
          ...settled("command", 0, 0, 0, [7, 32]),
        ]);
      });
    },
    120_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    "keeps the place in memory through an alarm with nothing due, so the next act reads nothing again, and puts every act that reaches it during a write into the next batch",
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const sql = async (label: string) =>
          (
            (await owner.request("/owner-metrics", { scope: owner.scope }))
              .body as RuntimeMetricPoint[]
          )
            .filter((point) => point.name === "activation_db_transactions" && point.label === label)
            .map(({ value, count }) => [value, count]);
        const act = async (key: string) => {
          const command = {
            ...advanceCommand(owner.world, key, 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity: 5000 },
          };
          expect((await owner.submit(command)).status).toBe(200);
          return sql("command");
        };
        const [[, loading]] = (await act("quiet-loads")) as [[number, number]];
        expect(loading).toBeGreaterThan(0);
        // Its one round trip is its batch: one statement, its own transaction.
        expect(await act("quiet-in-memory")).toEqual([[1, 1]]);
        // What an act slower than its recovery alarm meets: that alarm, delivered behind it.
        expect((await owner.request("/advance-clock", owner.scope)).status).toBe(200);
        expect(await sql("alarm")).toEqual([[0, 0]]);
        expect(await act("quiet-after-alarm")).toEqual([[1, 1]]);

        // Sixteen acts reach the mailbox together as one act's write begins: that write ends while
        // the owner is still stepping them, and the next one holds them all.
        const query = new URLSearchParams(owner.scope).toString();
        const read = async <T>(path: string) => (await owner.request(path, null)).body as T;
        const send = (key: string, rainIntensity: number) => {
          const command = {
            ...advanceCommand(owner.world, key, 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity },
          };
          return { id: command.commandId, answer: owner.submit(command) };
        };
        const count = 16;
        await read(`/scene/place-arrivals?${query}&count=${count}`);
        const arriving = Array.from({ length: count }, (_, index) =>
          send(`arriving-${index}`, 2000 + index * 100),
        );
        await expect
          .poll(() => read(`/scene/place-held?${query}`), { timeout: 30_000, interval: 50 })
          .toMatchObject({ arriving: count });
        await read(`/scene/place-memory?${query}`);
        const writing = send("arrivals-writing", 6000);
        for (const { answer } of [writing, ...arriving]) expect((await answer).status).toBe(200);
        const { batches } = await read<{ batches: string[][] }>(`/scene/place-memory?${query}`);
        expect(batches.map((batch) => batch.length)).toEqual([1, count]);
        expect(batches[0]).toEqual([writing.id]);
        expect([...batches[1]!].sort()).toEqual(arriving.map(({ id }) => id).sort());
      });
    },
    60_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    "steps the due work a running world leaves, from its acts and its alarm, on the place's memory, which it reads once",
    async () => {
      await withNativeWorldOwner(async (owner) => {
        // Decision of 2026-12-23: on a running world each act leaves its characters' reactions due
        // at its own time, and the act after it, or the alarm, finds them due.
        const query = new URLSearchParams(owner.scope).toString();
        const memory = async () =>
          (await owner.request(`/scene/place-memory?${query}`, null)).body as {
            loads: number;
            batches: string[][];
          };
        const acts = new Set<string>();
        const act = async (key: string) => {
          const command = {
            ...advanceCommand(owner.world, key, 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity: 1000 + acts.size * 1000 },
          };
          acts.add(command.commandId);
          expect((await owner.submit(command)).status).toBe(200);
        };
        // Due work: what a batch holds beside the client acts.
        const due = (batches: string[][]) => batches.flat().filter((id) => !acts.has(id));
        await new AutonomousScenarioDriver(owner, "restart", Promise.resolve()).start();
        await configureAutonomousOwner(owner, 1_000_000_000n, 4, false);
        await memory();
        for (let index = 0; index < 6; index += 1) await act(`running-${index}`);
        const fromActs = await memory();
        expect(due(fromActs.batches).length).toBeGreaterThan(0);
        // A minute later the alarm finds the reactions due and steps them on the memory too.
        await configureAutonomousOwner(owner, 1_000_060_000n, 4, false);
        expect((await owner.request("/advance-clock", owner.scope)).status).toBe(200);
        const fromAlarm = await memory();
        expect(due(fromAlarm.batches).length).toBeGreaterThan(0);
        await act("running-after-alarm");
        // The clock commands loaded the place; nothing since read it again.
        expect((await memory()).loads).toBe(1);
      });
    },
    60_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    "puts an act that arrives during an alarm's or a catch-up's write into the next batch, ahead of the due work left",
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const query = new URLSearchParams(owner.scope).toString();
        const read = async <T>(path: string) => (await owner.request(path, null)).body as T;
        const batches = async () =>
          (await read<{ batches: string[][] }>(`/scene/place-memory?${query}`)).batches;
        const act = async (key: string, rainIntensity: number) => {
          const command = {
            ...advanceCommand(owner.world, key, 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity },
          };
          return { id: command.commandId, answer: owner.submit(command) };
        };
        const held = (expected: Readonly<Record<string, unknown>>) =>
          expect
            .poll(() => read(`/scene/place-held?${query}`), { timeout: 30_000, interval: 50 })
            .toMatchObject(expected);
        // Its due work's write is held open: the act that arrives then steps at once (the lane is
        // free again while both wait), and the batch written next is the one that holds it.
        const arrivesDuringWrite = async (key: string, rainIntensity: number) => {
          await held({ held: true, active: null, depth: 1 });
          const { id, answer } = await act(key, rainIntensity);
          await held({ held: true, active: null, depth: 2 });
          await read(`/scene/place-hold?${query}`);
          expect((await answer).status).toBe(200);
          return id;
        };

        await new AutonomousScenarioDriver(owner, "restart", Promise.resolve()).start();
        await configureAutonomousOwner(owner, 1_000_000_000n, 4, false);
        expect((await (await act("during-loads", 1000)).answer).status).toBe(200);

        // Two minutes behind, so more than one deadline is due in one activation.
        await configureAutonomousOwner(owner, 1_000_120_000n, 4, false, false, false);
        await batches();
        await read(`/scene/place-hold?${query}&skip=0`);
        const alarm = owner.request("/advance-clock", owner.scope);
        const duringAlarm = await arrivesDuringWrite("during-alarm", 2000);
        expect((await alarm).status).toBe(200);
        const fromAlarm = await batches();
        expect(fromAlarm[0]).not.toContain(duringAlarm);
        expect(fromAlarm[1]).toContain(duringAlarm);

        // Five minutes behind: the alarm's one command leaves the rest to its Workflow's step, the
        // second batch written, which is held.
        await configureAutonomousOwner(owner, 1_000_420_000n, 1, false, true, false);
        await read(`/scene/place-hold?${query}&skip=1`);
        expect((await owner.request("/advance-clock", owner.scope)).status).toBe(200);
        const duringCatchUp = await arrivesDuringWrite("during-catch-up", 3000);
        await waitForOwnerSql(
          owner.sql,
          "SELECT count(*) FROM clockgrove.partition_states WHERE catch_up_run_id IS NOT NULL",
          "0",
          30_000,
        );
        const fromCatchUp = await batches();
        expect(fromCatchUp[1]).not.toContain(duringCatchUp);
        expect(fromCatchUp[2]).toContain(duringCatchUp);
        expect((await read<{ loads: number }>(`/scene/place-memory?${query}`)).loads).toBe(1);
      });
    },
    60_000,
  );
});
