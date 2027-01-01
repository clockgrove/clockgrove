// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 24
// test-claim: A place's owner keeps the place in memory and saves the acts that arrive during a
//   write as one batch call, answering nobody before commit, reloading after a failed write, losing
//   to a newer owner, leaving preconditions, retries, reused IDs and whatever stepping on memory
//   throws to committed rows, stepping a running clock's due work on its memory, and never saving
//   over a due step that wrote no event
import type {
  DueWorkPorts,
  JournalExecuteResult,
  JournalPostCommitNotifier,
  WorldCommandJournal,
} from "@clockgrove/application";
import {
  continuationCommand,
  continueWorldCommand,
  decodeClockCommand,
  executeWorldCommand,
  isClockCommand,
  JournalRevisionConflictError,
} from "@clockgrove/application";
import type { CommandEnvelope } from "@clockgrove/contracts";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { executeWorldKernel } from "@clockgrove/kernel";
import {
  currentTrace,
  type PostgreSqlClient,
  PostgreSqlDueWorkReader,
  PostgreSqlPlaceJournal,
  type PostgreSqlPlaceJournalTestHooks,
  PostgreSqlWorldCommandJournal,
  withTrace,
} from "@clockgrove/persistence";
import { describe, expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import {
  advanceCommand,
  byKey,
  commandCounts,
  commandRequest,
  type DatabaseFixture,
  kernelModel,
  type ProvisionedPartition,
  provisionTestWorld,
  pureStep,
  type TestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

// Issue 1968: a place's owner keeps the place in memory and saves its acts in batches, one call to
// `clockgrove.commit_place_batch` each. The expected side is today's per-command journal on its own
// database, fed the same acts in the order the batches wrote them.

type Act = CommandEnvelope<string, unknown>;

function act(world: TestWorld, key: string, type: string, payload: unknown): Act {
  const { tenantId, worldId, timelineId } = world.birth.world;
  return {
    schemaVersion: 1,
    commandId: decodeOpaqueId(key, "CommandId"),
    type,
    target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
    expected: {},
    issuedAt: world.birth.clock.wallEpoch,
    context: { version: 1, correlationId: `correlation-${key}`, requestId: key },
    attribution: { effectiveActorId: "integration-test", causalRootActionId: `action-${key}` },
    payload,
  } as unknown as Act;
}

const MINUTE = 60_000n;
/** Weather, time passing and refusals (a negative rain intensity, time running backwards). */
function mixedActs(world: TestWorld, prefix: string, count: number): Act[] {
  const start = BigInt(world.birth.state.simulationTime);
  return Array.from({ length: count }, (_, index) => {
    const key = `${prefix}-${index}`;
    if (index % 3 === 0)
      return act(world, key, "world.advance", {
        schemaVersion: 1,
        targetTime: start + BigInt(index + 1) * MINUTE,
        maxInputs: 64,
        maxEvents: 256,
      });
    if (index % 7 === 1)
      return act(world, key, "world.weather.set", { schemaVersion: 2, rainIntensity: -5 });
    if (index % 7 === 2)
      return act(world, key, "world.advance", {
        schemaVersion: 1,
        targetTime: start,
        maxInputs: 64,
        maxEvents: 256,
      });
    return act(world, key, "world.weather.set", {
      schemaVersion: 2,
      rainIntensity: (index * 997) % 10_000,
    });
  });
}

function weather(world: TestWorld, prefix: string, count: number): Act[] {
  return Array.from({ length: count }, (_, index) =>
    act(world, `${prefix}-${index}`, "world.weather.set", {
      schemaVersion: 2,
      rainIntensity: 1000 + index * 1000,
    }),
  );
}

/** Every statement a client sends, in order. */
function recording(client: PostgreSqlClient) {
  const statements: string[] = [];
  return {
    statements,
    client: {
      query: (text: string, values?: readonly unknown[]) => {
        statements.push(text);
        return client.query(text, values);
      },
    } satisfies PostgreSqlClient,
  };
}

/** The owner's reading of a client act's time and clock policy from the place's memory. */
type MemoryClock = {
  earnedInMemory(
    journal: PostgreSqlPlaceJournal,
    scope: Parameters<PostgreSqlPlaceJournal["clockFacts"]>[0],
    wallTime: bigint,
  ): Readonly<{ earned?: bigint; policyVersion: bigint }> | null | undefined;
};

/** The owner's due work on a place's memory, and today's catch-up and alarm through PostgreSQL. */
type PlaceClock = {
  withEarnedClock<T>(
    scope: Parameters<PostgreSqlPlaceJournal["clockFacts"]>[0],
    wallTime: () => bigint,
    ownerGeneration: bigint,
    correlationId: undefined,
    place: { journal: PostgreSqlPlaceJournal } | undefined,
    act: (run: Readonly<{ earned?: bigint; policyVersion: bigint }> | undefined) => Promise<T>,
  ): Promise<T>;
  clockAlarmPlan: PostgreSqlCommandOwner["clockAlarmPlan"];
  advanceClock: PostgreSqlCommandOwner["advanceClock"];
};

const LOAD = "AS aggregate";
const BATCH = "clockgrove.commit_place_batch";

async function claim(fixture: DatabaseFixture, provisioned: ProvisionedPartition, owner: string) {
  const { target, route } = provisioned.partition;
  const scope = { ...target, spaceId: route.spaceId };
  return withClient(fixture.environment, async (client) => {
    const commands = new PostgreSqlCommandOwner(client);
    return commands.claimClockOwner(scope, owner, await commands.clockOwnerGeneration(scope));
  });
}

function submit(provisioned: ProvisionedPartition, journal: WorldCommandJournal, command: Act) {
  // A clock control carries its decoded command and the server's time, here a fixed one.
  const request = commandRequest(provisioned, command);
  return executeWorldCommand(
    isClockCommand(command.type)
      ? {
          ...request,
          clockCommand: decodeClockCommand(command.type, command.payload),
          trustedWallTime: () => 1_700_000_000_000n,
        }
      : request,
    { journal, behavior: provisioned.behavior },
  );
}

/** Clock controls, rule controls and acts that read possessions, taken and refused. A control leaves
 * the place's revision as it is; a take names the revision it expects, from `revision`. */
function controlsAndPossessions(world: TestWorld, revision: bigint): Act[] {
  const hammer = { schemaVersion: 1, objectId: "beacon.hammer", containerId: "beacon.chest" };
  const held = (key: string, type: string, payload: unknown, committed: bigint) => {
    const command = act(world, key, type, payload);
    return {
      ...command,
      expected: { partitionRevision: revision + committed },
      attribution: { ...command.attribution, effectiveActorId: "beacon.master" },
    };
  };
  return [
    act(world, "rules-off", "DisableRule", { schemaVersion: 1 }),
    held("take", "containment.put", hammer, 0n),
    act(world, "pause", "PauseWorld", { schemaVersion: 1 }),
    act(world, "resume", "ResumeWorld", { schemaVersion: 1 }),
    held("drop", "containment.remove", hammer, 1n),
    act(world, "rules-on", "EnableRule", { schemaVersion: 1 }),
    held("take-nothing", "containment.put", { ...hammer, objectId: "beacon.nothing" }, 2n),
    act(world, "pause-again", "PauseWorld", { schemaVersion: 1 }),
  ] as Act[];
}

function untimed(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) =>
    key === "recordedAt" || key === "event_bytes"
      ? undefined
      : typeof item === "bigint"
        ? `${item}n`
        : byKey(item),
  );
}

/** Canonical rows, without timestamps or transaction stamps, as one comparable text. */
function canonicalRows(truth: (sql: string) => Promise<string>) {
  const rows = (table: string, order: string) =>
    `(SELECT coalesce(jsonb_agg(to_jsonb(t) - coalesce((SELECT array_agg(column_name::text)
        FROM information_schema.columns WHERE table_schema = 'clockgrove' AND table_name = '${table}'
         AND (data_type LIKE 'timestamp%' OR data_type = 'xid8' OR column_name IN ('transaction_id', 'journal_position', 'trace_id'))), '{}')
        ORDER BY ${order}), '[]'::jsonb) FROM clockgrove.${table} AS t)`;
  return truth(
    `SELECT jsonb_build_object(
       'receipts', ${rows("command_receipts", "t.command_id")},
       'decisions', ${rows("authority_decisions", "t.command_id")},
       'events', ${rows("events", "t.partition_sequence, t.event_id")},
       'dispatches', ${rows("event_dispatches", "t.event_id")},
       'schedules', ${rows("partition_schedules", "t.schedule_id, t.idempotency_key")},
       'state', ${rows("partition_states", "t.partition_id")})::text`,
  );
}

describe("a place keeps itself in memory and saves acts in batches", () => {
  it("writes acts that arrive during a write as one next batch, with the rows today's journal writes", async () => {
    const world = await testWorld();
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      await withDisposableDatabase(async (expectedFixture: DatabaseFixture) => {
        await applyMigrations(expectedFixture.tools, expectedFixture.environment);
        const provisioned = await provisionTestWorld(fixture, world, "principal-place");
        const expected = await provisionTestWorld(expectedFixture, world, "principal-place");
        const generation = await claim(fixture, provisioned, "owner-a");
        await claim(expectedFixture, expected, "owner-a");
        const acts = mixedActs(world, "mixed", 30);
        const order: string[] = [];
        // Each write is held open until the test lets it go; `started` resolves as one begins.
        let gate = Promise.withResolvers<void>();
        let started = Promise.withResolvers<void>();
        const hooks: PostgreSqlPlaceJournalTestHooks = {
          beforeWrite: async (ids) => {
            order.push(...ids);
            const held = gate.promise;
            started.resolve();
            await held;
          },
        };
        const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
        const answers = await withClient(fixture.environment, async (raw) => {
          const { client, statements } = recording(raw);
          const journal = new PostgreSqlPlaceJournal(client, {
            ownerGeneration: generation,
            testHooks: hooks,
          });
          // Each wave of acts arrives while the previous write is in flight.
          const all: Promise<unknown>[] = [];
          for (let wave = 0; wave < acts.length; wave += 6) {
            for (const command of acts.slice(wave, wave + 6))
              all.push(submit(provisioned, journal, command));
            await started.promise;
            await settle();
            const open = gate;
            gate = Promise.withResolvers<void>();
            started = Promise.withResolvers<void>();
            open.resolve();
            await started.promise;
          }
          gate.resolve();
          const settled = await Promise.all(all);
          // The place was read once; every write was exactly one statement, the batch function.
          expect(statements.filter((text) => text.includes(LOAD))).toHaveLength(1);
          const writes = statements.filter((text) => text.includes(BATCH));
          expect(writes).toHaveLength(journal.batches.length);
          expect(statements.filter((text) => /^\s*(BEGIN|COMMIT)/iu.test(text))).toHaveLength(0);
          // The first act is written alone; every act of a wave arrives while the previous write is
          // held open, so each wave is exactly the next batch.
          expect(journal.batches).toEqual([1, 5, 6, 6, 6, 6]);
          return settled;
        });
        const byId = new Map(acts.map((command) => [command.commandId, command]));
        expect(order).toHaveLength(acts.length);
        const lone = await withClient(expectedFixture.environment, async (client) => {
          const results: unknown[] = [];
          for (const id of order)
            results.push(
              await executeWorldCommand(commandRequest(expected, byId.get(id as never)!), {
                journal: new PostgreSqlWorldCommandJournal(client),
                behavior: expected.behavior,
              }),
            );
          return results;
        });
        const answerOf = new Map(order.map((id, index) => [id, lone[index]]));
        // Timestamps are not part of an answer's promise; everything else is byte for byte.
        expect(untimed(answers)).toBe(
          untimed(acts.map((command) => answerOf.get(command.commandId))),
        );
        const outcomes = new Set(
          (answers as JournalExecuteResult[]).map((answer) => answer.outcome ?? "committed"),
        );
        expect([...outcomes].sort()).toEqual(["committed", "rejected"]);
        const got = JSON.parse(await canonicalRows(truthOf(fixture)));
        const want = JSON.parse(await canonicalRows(truthOf(expectedFixture)));
        expect(untimed(got)).toBe(untimed(want));
      });
    });
  });

  it("batches clock controls, rule controls and acts that read possessions, with the rows today's journal writes", async () => {
    const world = await testWorld("fixture+visitors");
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      await withDisposableDatabase(async (expectedFixture: DatabaseFixture) => {
        await applyMigrations(expectedFixture.tools, expectedFixture.environment);
        const provisioned = await provisionTestWorld(fixture, world, "principal-place");
        const expected = await provisionTestWorld(expectedFixture, world, "principal-place");
        const generation = await claim(fixture, provisioned, "owner-a");
        await claim(expectedFixture, expected, "owner-a");
        const revision = BigInt(
          await truthOf(fixture)("SELECT revision::text FROM clockgrove.partition_states"),
        );
        const [first, ...rest] = controlsAndPossessions(world, revision);
        // Only the first write is held open, until the test lets it go.
        const gate = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        let hold: Promise<void> | undefined = gate.promise;
        const order: string[] = [];
        const answers = await withClient(fixture.environment, async (raw) => {
          const { client, statements } = recording(raw);
          const journal = new PostgreSqlPlaceJournal(client, {
            ownerGeneration: generation,
            testHooks: {
              beforeWrite: async (ids) => {
                order.push(...ids);
                const held = hold;
                hold = undefined;
                started.resolve();
                await held;
              },
            },
          });
          const all: Promise<unknown>[] = [submit(provisioned, journal, first!)];
          // An act run alone starts no write: the batches below then show it.
          await Promise.race([started.promise, all[0]]);
          // The rest arrive while the first write is held open: every one steps on the memory. The
          // take after the unwritten pause and resume names the policy they set, and still batches;
          // the alarm meanwhile plans under the committed policy and the stepped one.
          const scope = {
            ...provisioned.partition.target,
            spaceId: provisioned.partition.route.spaceId,
          };
          const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
          for (const command of rest) {
            if (command.commandId !== rest[3]!.commandId) {
              all.push(submit(provisioned, journal, command));
              continue;
            }
            await settle();
            const { version } = journal.clockFacts(scope)!.policy;
            expect(journal.alarmFacts(scope)!.map((facts) => facts.policy.version)).toEqual([
              version - 2n,
              version,
            ]);
            all.push(submit(provisioned, journal.forAct({}, version), command));
            await settle();
          }
          await settle();
          gate.resolve();
          const settled = await Promise.all(all);
          expect(journal.batches).toEqual([1, rest.length]);
          expect(statements.filter((text) => text.includes(LOAD))).toHaveLength(1);
          expect(statements.filter((text) => text.includes(BATCH))).toHaveLength(2);
          return settled;
        });
        // Today's journal decides the same acts one by one, in the order the batches wrote them.
        const byId = new Map([first!, ...rest].map((command) => [command.commandId, command]));
        const lone = new Map<string, unknown>();
        await withClient(expectedFixture.environment, async (client) => {
          for (const id of order)
            lone.set(
              id,
              await submit(
                expected,
                new PostgreSqlWorldCommandJournal(client),
                byId.get(id as never)!,
              ),
            );
        });
        expect(order).toHaveLength(byId.size);
        expect(untimed(answers)).toBe(
          untimed([first!, ...rest].map((command) => lone.get(command.commandId))),
        );
        expect(
          (answers as JournalExecuteResult[]).map((answer) => answer.outcome ?? "committed"),
        ).toEqual([...Array(6).fill("committed"), "rejected", "committed"]);
        const got = JSON.parse(await canonicalRows(truthOf(fixture)));
        const want = JSON.parse(await canonicalRows(truthOf(expectedFixture)));
        expect(untimed(got)).toBe(untimed(want));
      });
    });
  });

  it("answers and notifies nobody before commit, and a failed write leaves nothing and reloads", async () => {
    const world = await testWorld();
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const provisioned = await provisionTestWorld(fixture, world, "principal-place");
      const generation = await claim(fixture, provisioned, "owner-a");
      const truth = truthOf(fixture);
      const born = BigInt(await truth("SELECT revision FROM clockgrove.partition_states"));
      const notified: (string | undefined)[] = [];
      const notifier: JournalPostCommitNotifier = {
        notify: async () => {
          notified.push(currentTrace()?.traceId);
        },
      };
      let release = () => {};
      let held: Promise<void> = Promise.resolve();
      let fail = false;
      const head = async () =>
        BigInt(await truth("SELECT max(partition_sequence) FROM clockgrove.events"));
      // How many acts were notified once a read made between the commit and its notifiers went on.
      const readers: Promise<number>[] = [];
      await withClient(fixture.environment, async (raw) => {
        const { client, statements } = recording(raw);
        const journal: PostgreSqlPlaceJournal = new PostgreSqlPlaceJournal(client, {
          ownerGeneration: generation,
          notifier,
          testHooks: {
            beforeWrite: () => held,
            failBeforeCommit: () => fail,
            afterCommit: async () => {
              readers.push(journal.notified(await head()).then(() => notified.length));
            },
          },
        });
        const [first, second, third] = weather(world, "held", 3);
        held = new Promise((resolve) => {
          release = resolve;
        });
        const answered: string[] = [];
        const traceOf = (command: Act) =>
          String([first, second, third].indexOf(command) + 1).repeat(32);
        const pending = [first!, second!, third!].map((command) =>
          withTrace({ traceId: traceOf(command) }, () =>
            submit(provisioned, journal, command),
          ).then((answer) => {
            answered.push(command.commandId);
            return answer;
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(answered).toEqual([]);
        expect(notified).toEqual([]);
        // A read that saw nothing of the batch does not wait for it.
        await journal.notified(await head());
        for (const command of [first!, second!, third!])
          expect(await commandCounts(truth, command.commandId)).toBe("0|0|0");
        release();
        await Promise.all(pending);
        expect(answered).toEqual([first!.commandId, second!.commandId, third!.commandId]);
        // Each in its own act's trace, though one write answers them all.
        expect(notified).toEqual([first!, second!, third!].map(traceOf));
        expect(notified).toHaveLength(3);
        expect(await Promise.all(readers)).toEqual([1, 3]);
        const before = await canonicalRows(truth);
        // The write fails inside the batch function: no act is answered, notified or stored.
        fail = true;
        const failing = weather(world, "failing", 3);
        const refused = await Promise.allSettled(
          failing.map((command) => submit(provisioned, journal, command)),
        );
        expect(refused.map((outcome) => outcome.status)).toEqual([
          "rejected",
          "rejected",
          "rejected",
        ]);
        expect(notified).toHaveLength(3);
        expect(await canonicalRows(truth)).toBe(before);
        // The memory was thrown away: the next act reads the place again and commits on it.
        fail = false;
        const loads = statements.filter((text) => text.includes(LOAD)).length;
        const [next] = weather(world, "after-failure", 1);
        const answer = await submit(provisioned, journal, next!);
        expect(statements.filter((text) => text.includes(LOAD)).length).toBe(loads + 1);
        const revision = await truth("SELECT revision FROM clockgrove.partition_states");
        expect(BigInt(revision)).toBeGreaterThan(born);
        expect(answer.value).toMatchObject({ status: "committed", revision });

        // A pause whose write then fails: an act decided on the paused memory is fenced by the
        // paused policy, so run alone after the failure it meets a clock-policy conflict on the
        // committed rows, where the clock still runs, and is decided again with a fresh catch-up.
        const scope = {
          ...provisioned.partition.target,
          spaceId: provisioned.partition.route.spaceId,
        };
        await submit(
          provisioned,
          journal,
          act(world, "running", "ResumeWorld", { schemaVersion: 1 }),
        );
        const running = journal.clockFacts(scope)!.policy;
        expect(running.running).toBe(true);
        fail = true;
        held = new Promise((resolve) => {
          release = resolve;
        });
        const pause = act(world, "pause-fails", "PauseWorld", { schemaVersion: 1 });
        const pausing = submit(provisioned, journal, pause).catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 50));
        const owner = new PostgreSqlCommandOwner(client) as unknown as MemoryClock;
        const decided = owner.earnedInMemory(journal, scope, 1_700_000_060_000n);
        expect(decided).toMatchObject({ policyVersion: running.version + 1n });
        release();
        expect(await pausing).toBeInstanceOf(Error);
        fail = false;
        const [after] = weather(world, "after-failed-pause", 1);
        const lone = await submit(
          provisioned,
          new PostgreSqlWorldCommandJournal(
            client,
            undefined,
            {},
            undefined,
            undefined,
            decided!.policyVersion,
          ),
          after!,
        ).catch((error: unknown) => error);
        expect(lone).toBeInstanceOf(JournalRevisionConflictError);
        expect(lone).toMatchObject({ kind: "clock-policy" });
        expect(await commandCounts(truth, after!.commandId)).toBe("0|0|0");
      });
    });
  });

  it("holds a read back for the notifiers of every batch it saw, and for no batch still being written", async () => {
    const world = await testWorld();
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const provisioned = await provisionTestWorld(fixture, world, "principal-place");
      const generation = await claim(fixture, provisioned, "owner-a");
      const truth = truthOf(fixture);
      const head = async () =>
        BigInt(await truth("SELECT max(head_sequence) FROM clockgrove.timeline_partitions"));
      const [writing, notify, write] = Array.from({ length: 3 }, () =>
        Promise.withResolvers<void>(),
      );
      const heads: bigint[] = [];
      const notified: string[] = [];
      const notifier: JournalPostCommitNotifier = {
        notify: async ({ events }) => {
          await notify!.promise;
          notified.push(events[0]!.commandId);
        },
      };
      let lose = false;
      await withClient(fixture.environment, async (client) => {
        // The connection an owner gives: the next batch is written while the last one's acts are answered.
        const journal: PostgreSqlPlaceJournal = new PostgreSqlPlaceJournal(
          (work) =>
            work({
              query: async (text, values) => {
                const answer = await client.query(text, values);
                if (lose && text.includes(BATCH)) throw new Error("the reply was lost");
                return answer;
              },
            }),
          {
            ownerGeneration: generation,
            notifier,
            testHooks: {
              // Each act arrives while the one before it is being written, so it is the next batch.
              beforeWrite: async () => {
                heads.push(await head());
                const next = acts.shift();
                if (next) await arrive(next);
                else if (!lose) {
                  writing!.resolve();
                  await write!.promise;
                }
              },
            },
          },
        );
        const [first, second, third, last] = weather(world, "overlapping", 4);
        const acts = [second!, third!];
        const answers: Promise<unknown>[] = [];
        const arrive = async (command: Act) => {
          const stepped = Promise.withResolvers<void>();
          answers.push(
            submit(
              provisioned,
              journal.forAct({ notifier, stepped: () => stepped.resolve() }),
              command,
            ),
          );
          await stepped.promise;
        };
        await arrive(first!);
        await writing!.promise;
        // Two batches are committed and unnotified, and a third is on its way to PostgreSQL.
        const [born, one, two] = heads;
        expect(born! < one! && one! < two!).toBe(true);
        await journal.notified(born!);
        const readers = [one!, two!].map((saw) => journal.notified(saw).then(() => [...notified]));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(notified).toEqual([]);
        notify!.resolve();
        expect(await Promise.all(readers)).toEqual([
          [first!.commandId],
          [first!.commandId, second!.commandId],
        ]);
        write!.resolve();
        await Promise.all(answers);
        // A batch committed and its reply lost, as when its owner ends there, notifies nobody and holds
        // nobody back, and its act's retry finds the first answer.
        lose = true;
        await expect(submit(provisioned, journal, last!)).rejects.toThrow();
        lose = false;
        await journal.notified(await head());
        expect(notified).toHaveLength(3);
        expect(await commandCounts(truth, last!.commandId)).toBe("1|1|1");
        expect((await submit(provisioned, journal, last!)).value).toMatchObject({
          status: "committed",
        });
        expect(await commandCounts(truth, last!.commandId)).toBe("1|1|1");
      });
    });
  });

  it("reloads when the place moved on without it, and of two owners at once only the newest commits", async () => {
    const world = await testWorld();
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const provisioned = await provisionTestWorld(fixture, world, "principal-place");
      const truth = truthOf(fixture);
      const born = BigInt(await truth("SELECT revision FROM clockgrove.partition_states"));
      const first = await claim(fixture, provisioned, "owner-a");
      await withClient(fixture.environment, async (rawA) => {
        const a = recording(rawA);
        const ownerA = new PostgreSqlPlaceJournal(a.client, { ownerGeneration: first });
        const [one, lone, two] = weather(world, "moved", 3);
        await submit(provisioned, ownerA, one!);
        // Another writer moves the head: A's next batch is refused as stale, A reloads and re-steps.
        await withClient(fixture.environment, (client) =>
          executeWorldCommand(commandRequest(provisioned, { ...lone!, expected: {} }), {
            journal: new PostgreSqlWorldCommandJournal(client),
            behavior: provisioned.behavior,
          }),
        );
        const moved = BigInt(await truth("SELECT revision FROM clockgrove.partition_states"));
        expect(moved).toBeGreaterThan(born);
        const answer = await submit(provisioned, ownerA, two!);
        const revision = await truth("SELECT revision FROM clockgrove.partition_states");
        expect(BigInt(revision)).toBeGreaterThan(moved);
        expect(answer.value).toMatchObject({ status: "committed", revision });
        expect(a.statements.filter((text) => text.includes(LOAD))).toHaveLength(2);
        expect(a.statements.filter((text) => text.includes(BATCH))).toHaveLength(3);
        expect(ownerA.staleBatches).toBe(1);
        expect(await commandCounts(truth, two!.commandId)).toBe("1|1|1");

        // Owner B takes the place while A still holds its memory; both write at once.
        const second = await claim(fixture, provisioned, "owner-b");
        expect(second).toBe(first + 1n);
        await withClient(fixture.environment, async (rawB) => {
          const ownerB = new PostgreSqlPlaceJournal(rawB, { ownerGeneration: second });
          const [fromA, fromB] = [weather(world, "race-a", 1)[0]!, weather(world, "race-b", 1)[0]!];
          const [raceA, raceB] = await Promise.allSettled([
            submit(provisioned, ownerA, fromA),
            submit(provisioned, ownerB, fromB),
          ]);
          expect(raceB).toMatchObject({
            status: "fulfilled",
            value: {
              value: {
                status: "committed",
                revision: await truth("SELECT revision FROM clockgrove.partition_states"),
              },
            },
          });
          expect(raceA.status).toBe("rejected");
          const reason = (raceA as PromiseRejectedResult).reason;
          expect(reason).toBeInstanceOf(JournalRevisionConflictError);
          expect(reason).toMatchObject({
            kind: "owner-generation",
            expected: first,
            actual: second,
          });
          expect(await commandCounts(truth, fromA.commandId)).toBe("0|0|0");
          expect(await commandCounts(truth, fromB.commandId)).toBe("1|1|1");
          expect(a.statements.filter((text) => text.includes(LOAD))).toHaveLength(3);
        });
      });
    });
  });

  it("decides preconditions, retries and reused IDs against committed rows, and fences everything it holds", async () => {
    const world = await testWorld();
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const provisioned = await provisionTestWorld(fixture, world, "principal-place");
      const truth = truthOf(fixture);
      const revision = async () =>
        BigInt(await truth("SELECT revision FROM clockgrove.partition_states"));
      const generation = await claim(fixture, provisioned, "owner-a");
      let held: Promise<void> = Promise.resolve();
      let fail = false;
      await withClient(fixture.environment, async (raw) => {
        const { client, statements } = recording(raw);
        const journal = new PostgreSqlPlaceJournal(client, {
          ownerGeneration: generation,
          testHooks: { beforeWrite: () => held, failBeforeCommit: () => fail },
        });
        const [one, lone, two, three, four, five, filler] = weather(world, "fenced", 7);
        await submit(provisioned, journal, one!);
        // The place and every fact read with it come from one snapshot.
        expect(statements).toHaveLength(2);
        expect(statements[0]).toContain(LOAD);
        expect(statements[0]).toContain("AS schedules");
        expect(statements[0]).toContain("AS cognition");
        expect(statements[1]).toContain(BATCH);
        await withClient(fixture.environment, (other) =>
          executeWorldCommand(commandRequest(provisioned, lone!), {
            journal: new PostgreSqlWorldCommandJournal(other),
            behavior: provisioned.behavior,
          }),
        );
        // Memory is behind: a caller expecting the committed revision is not refused from memory.
        const expecting = { ...two!, expected: { partitionRevision: await revision() } };
        const first = await submit(provisioned, journal, expecting);
        expect(first.value).toMatchObject({ status: "committed" });
        // Its exact retry, the revision now past what it expected, gets that first answer.
        expect(untimed(await submit(provisioned, journal, expecting))).toBe(untimed(first));

        // Memory is ahead: while a write that then fails is held, an act expecting the committed
        // revision waits for it, and commits once it has failed.
        let release = () => {};
        held = new Promise((resolve) => {
          release = resolve;
        });
        fail = true;
        const failing = submit(provisioned, journal, three!).catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 50));
        let settled = false;
        const waiting = submit(provisioned, journal, {
          ...four!,
          expected: { partitionRevision: await revision() },
        }).finally(() => {
          settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(settled).toBe(false);
        release();
        expect(await failing).toBeInstanceOf(Error);
        fail = false;
        expect((await waiting).value).toMatchObject({ status: "committed" });

        // A reused command ID in a batch refuses that act alone; the act beside it commits.
        held = new Promise((resolve) => {
          release = resolve;
        });
        const front = submit(provisioned, journal, filler!);
        await new Promise((resolve) => setTimeout(resolve, 50));
        const reused = submit(provisioned, journal, {
          ...one!,
          payload: { schemaVersion: 2, rainIntensity: 7 },
        }).catch((error: unknown) => error);
        const beside = submit(provisioned, journal, five!);
        release();
        await front;
        expect(await reused).toMatchObject({ name: "CommandIdempotencyInvariantError" });
        expect((await beside).value).toMatchObject({ status: "committed" });
        expect(journal.batches.at(-1)).not.toBe(2);

        // A trusted advance earned under another clock policy gets today's clock-policy conflict.
        const policy = {
          executeWorldCommand: (
            ...args: Parameters<PostgreSqlPlaceJournal["executeWorldCommand"]>
          ) =>
            journal.executeWorldCommand(args[0], args[1], args[2], args[3], args[4], args[5], 999n),
        };
        await expect(
          executeWorldCommand(commandRequest(provisioned, weather(world, "policy", 1)[0]!), {
            journal: policy,
            behavior: provisioned.behavior,
          }),
        ).rejects.toMatchObject({ kind: "clock-policy", expected: 999n });
        // Answers to paid work are recorded as today's journal records them.
        await expect(
          journal.recordUtilityAnswer(commandRequest(provisioned, five!) as never, {}),
        ).rejects.toThrow("Missing utility dispatch");
      });

      // Change one saved fact at a time. Each mismatch must win before the invalid act.
      const call = (override: string, acts: string) =>
        truth(`SELECT clockgrove.commit_place_batch(jsonb_build_object(
            'tenantId', s.tenant_id, 'worldId', s.world_id, 'timelineId', s.timeline_id,
            'partitionId', s.partition_id, 'spaceId', s.space_id,
            'streamId', t.stream_id, 'generation', s.clock_owner_generation::text,
            'revision', s.revision::text, 'headSequence', h.head_sequence::text,
            'documentHash', s.document_hash, 'stateHash', s.state_hash,
            'packContentHash', i.content_hash, 'continuationHash', s.continuation_hash,
            'continuationCommandId', s.continuation_command_id, 'clockPolicy', s.clock_policy::text
          ) || '${override}'::jsonb, '${acts}'::jsonb, '{"callers":[{}],"dispatches":[],"records":[]}'::jsonb, '[]'::json)
          FROM clockgrove.partition_states AS s
          JOIN clockgrove.timeline_partitions AS h USING (tenant_id, world_id, timeline_id, partition_id)
          JOIN clockgrove.streams AS t ON t.tenant_id = s.tenant_id AND t.partition_id = s.partition_id
          LEFT JOIN clockgrove_birth.pack_installations AS i ON i.tenant_id = s.tenant_id AND i.world_id = s.world_id`);
      const elsewhere = `[{"by":0,"target":{},"route":{"partitionId":"elsewhere"},"events":[],"stableResult":null,"projectionDelta":null}]`;
      for (const field of [
        "headSequence",
        "revision",
        "generation",
        "routingEpoch",
        "packContentHash",
        "documentHash",
        "stateHash",
        "continuationCommandId",
      ]) {
        await expect(call(JSON.stringify({ [field]: "-1" }), elsewhere), field).rejects.toThrow(
          "place_stale",
        );
      }
      await expect(call(`{"continuationHash":"${"0".repeat(64)}"}`, elsewhere)).rejects.toThrow(
        "place_stale",
      );
      await expect(call(`{"clockPolicy":"[]"}`, elsewhere)).rejects.toThrow("place_stale");
      await expect(call("{}", elsewhere)).rejects.toThrow("place act outside its place");
    });
  });
  it("leaves whatever stepping on memory throws to committed rows: an unwritten continuation and another writer's eventless chunk", async () => {
    const world = await testWorld();
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const provisioned = await provisionTestWorld(fixture, world, "principal-place");
      const truth = truthOf(fixture);
      const generation = await claim(fixture, provisioned, "owner-a");
      const { partition, behavior } = provisioned;
      const scope = { ...partition.target, partitionId: partition.route.partitionId };
      let held: Promise<void> = Promise.resolve();
      let fail = false;
      await withClient(fixture.environment, async (client) => {
        await withClient(fixture.environment, async (other) => {
          const journal = new PostgreSqlPlaceJournal(client, {
            ownerGeneration: generation,
            testHooks: { beforeWrite: () => held, failBeforeCommit: () => fail },
          });
          const ports = (on: PostgreSqlClient, through: WorldCommandJournal): DueWorkPorts => ({
            journal: through,
            behavior,
            dueWork: new PostgreSqlDueWorkReader(on),
            kernel: executeWorldKernel,
          });
          const owner = ports(client, journal);
          const elsewhere = ports(other, new PostgreSqlWorldCommandJournal(other));
          const eventCount = (id: string) =>
            truth(
              `SELECT result->'value'->>'eventCount' FROM clockgrove.command_receipts WHERE command_id = '${id}'`,
            );
          const budget = { maxInputs: 1, maxEvents: 256 };
          const start = BigInt(world.birth.state.simulationTime);

          // Another writer advances an eventless chunk: the owner's memory still names that chunk as
          // next, at the same revision and head, and the next correct chunk commits.
          const model = kernelModel(world);
          const long = advanceCommand(world, "chain", start + 600_000n, null, budget);
          expect((await submit(provisioned, journal, long)).value).toMatchObject({
            status: "committed",
            complete: false,
          });
          let result = pureStep(world, model, long);
          let overtaken: string | undefined;
          for (let chunk = 1; overtaken === undefined; chunk += 1) {
            expect(result.complete).toBe(false);
            expect(chunk).toBeLessThan(64);
            const open = await new PostgreSqlDueWorkReader(client).pendingWork(
              provisioned.authorization,
              scope,
            );
            const next = continuationCommand(
              open!.continuation!.commandId,
              open!.continuation!.record,
            );
            // What this chunk will do, from the pure model, before anyone runs it.
            const ahead = pureStep(world, { ...model }, next, long, result.continuation);
            const eventless = ahead.events.length === 0 && !ahead.complete;
            const ran = await continueWorldCommand(partition, eventless ? elsewhere : owner);
            expect(ran?.value).toMatchObject({ status: "committed" });
            result = pureStep(world, model, next, long, result.continuation);
            if (eventless) overtaken = next.commandId;
          }
          expect(await eventCount(overtaken)).toBe("0");
          const correct = await continueWorldCommand(partition, owner);
          expect(correct?.value).toMatchObject({ status: "committed" });
          // The lone run left no obsolete memory: the chunk after it commits through the owner too.
          if (correct?.value.status === "committed" && !correct.value.complete)
            expect((await continueWorldCommand(partition, owner))?.value).toMatchObject({
              status: "committed",
            });
          while (await continueWorldCommand(partition, elsewhere)) {}

          // An act that would meet an unwritten continuation waits for that write, and once it has
          // failed is answered from committed rows, where no continuation is open.
          let release = () => {};
          held = new Promise((resolve) => {
            release = resolve;
          });
          fail = true;
          const opening = advanceCommand(world, "unwritten", start + 1_200_000n, null, budget);
          const failing = submit(provisioned, journal, opening).catch((error: unknown) => error);
          await new Promise((resolve) => setTimeout(resolve, 50));
          let settled = false;
          const [rain] = weather(world, "behind-chain", 1);
          const waiting = submit(provisioned, journal, rain!).finally(() => {
            settled = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(settled).toBe(false);
          release();
          expect(await failing).toBeInstanceOf(Error);
          fail = false;
          expect((await waiting).value).toMatchObject({ status: "committed" });
          expect(
            await truth(
              "SELECT coalesce(continuation_command_id, '-') FROM clockgrove.partition_states",
            ),
          ).toBe("-");
          expect(await commandCounts(truth, "unwritten")).toBe("0|0|0");
        });
      });
    });
  });
  it("keeps a drained place across unchanged exclusive work and drops it after a lone change", async () => {
    const world = await testWorld();
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const provisioned = await provisionTestWorld(fixture, world, "principal-place");
      const truth = truthOf(fixture);
      const generation = await claim(fixture, provisioned, "owner-a");
      const { target, route } = provisioned.partition;
      const scope = { ...target, spaceId: route.spaceId };
      await withClient(fixture.environment, async (client) => {
        const journal = new PostgreSqlPlaceJournal(client, { ownerGeneration: generation });
        const [first, change, next] = weather(world, "exclusive", 3);
        const answer = await submit(provisioned, journal, first!);
        const initial = journal.clockFacts(scope);
        await journal.exclusive(async () => {
          expect(journal.clockFacts(scope)).toBeUndefined();
          expect(await commandCounts(truth, first!.commandId)).toBe("1|1|3");
        });
        expect(journal.clockFacts(scope)).toEqual(initial);
        // A retry reads its receipt alone, without moving the place.
        const alone = journal.forAct({ alone: true });
        expect(untimed(await submit(provisioned, alone, first!))).toBe(untimed(answer));
        expect(journal.clockFacts(scope)).toEqual(initial);
        await submit(provisioned, alone, change!);
        expect(journal.clockFacts(scope)).toBeUndefined();
        const revision = BigInt(await truth("SELECT revision FROM clockgrove.partition_states"));
        expect(revision).toBeGreaterThan(initial!.revision);
        const following = await submit(provisioned, journal, {
          ...next!,
          expected: { partitionRevision: revision },
        });
        expect(following.value).toMatchObject({
          status: "committed",
          revision: String(revision + 1n),
        });
        // Cross the existing 64-batch history limit. Every answer is durable on idle.
        for (let index = 0; index < 64; index++) {
          await submit(
            provisioned,
            journal,
            act(world, `idle-${index}`, "world.weather.set", {
              schemaVersion: 2,
              rainIntensity: index,
            }),
          );
        }
        await journal.exclusive(async () => {
          expect(journal.idle).toBe(true);
          expect(await commandCounts(truth, "idle-63")).toBe("1|1|1");
        });
        expect(journal.batches).toHaveLength(64);
        expect(journal.batchesWritten).toBe(66);
        expect(journal.loads).toBe(2);
        expect(journal.clockFacts(scope)?.revision).toBe(
          BigInt(await truth("SELECT revision FROM clockgrove.partition_states")),
        );
      });
    });
  });

  it("drops a place that due work changed without an event, and refuses a batch stepped before it", async () => {
    // On a running world each act leaves its characters' reactions due at its own time. The due step
    // for a character who is busy writes no event: the same revision, head, continuation and policy
    // over another state and queue. Catch-up and the alarm run it on committed rows beside the memory.
    const world = await testWorld();
    const WALL = 1_700_000_000_000n;
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const provisioned = await provisionTestWorld(fixture, world, "principal-place");
      const truth = truthOf(fixture);
      const generation = await claim(fixture, provisioned, "owner-a");
      const { target, route } = provisioned.partition;
      const scope = { ...target, spaceId: route.spaceId };
      const stored = async () =>
        JSON.parse(
          await truth(
            `SELECT jsonb_build_object(
               'fenced', jsonb_build_array(state.revision::text, head.head_sequence::text,
                 state.continuation_hash, state.clock_policy),
               'document', state.document_hash,
               'queue', (SELECT jsonb_agg(idempotency_key ORDER BY idempotency_key)
                           FROM clockgrove.partition_schedules WHERE status = 'pending'))::text
               FROM clockgrove.partition_states AS state
               JOIN clockgrove.timeline_partitions AS head USING (tenant_id, timeline_id, partition_id)`,
          ),
        ) as { fenced: unknown[]; document: string; queue: string[] };
      await withClient(fixture.environment, async (ownerClient) => {
        const lone = new PostgreSqlWorldCommandJournal(ownerClient);
        const policy = { simulationMillisecondsPerWallMillisecond: 1, catchUpCapMs: 1_000_000n };
        await submit(
          provisioned,
          lone,
          act(world, "quiet-policy", "SetClockPolicy", { schemaVersion: 1, ...policy }),
        );
        await submit(
          provisioned,
          lone,
          act(world, "quiet-resume", "ResumeWorld", { schemaVersion: 1 }),
        );
        await withClient(fixture.environment, async (client) => {
          const owner = new PostgreSqlCommandOwner(ownerClient) as unknown as PlaceClock;
          const clientAct = async (journal: PostgreSqlPlaceJournal, command: Act, wall: bigint) => {
            const request = commandRequest(provisioned, command);
            const answer = await owner.withEarnedClock(
              scope,
              () => wall,
              generation,
              undefined,
              { journal },
              (clock) =>
                executeWorldCommand(
                  clock?.earned === undefined ? request : { ...request, runAt: clock.earned },
                  {
                    journal: journal.forAct({}, clock?.policyVersion),
                    behavior: provisioned.behavior,
                  },
                ),
            );
            expect(answer.value).toMatchObject({ status: "committed" });
          };
          /** The alarm's due step on committed rows; `quiet` when its character is busy. */
          const dueStep = async (wall: bigint, id: string, quiet: boolean) => {
            const before = await stored();
            const plan = await owner.clockAlarmPlan(scope, wall, generation);
            const step = await owner.advanceClock(scope, wall, {
              activationId: id,
              policyVersion: plan.policyVersion,
              admit: true,
              ownerGeneration: generation,
            });
            const after = await stored();
            expect(step.commands.map(({ events }) => events.length)).toEqual(quiet ? [0] : [2]);
            expect(after.fenced[3]).toEqual(before.fenced[3]);
            expect(after.queue).not.toEqual(before.queue);
            expect(after.document).not.toBe(before.document);
            // Without an event nothing the batch's fence named before has changed.
            if (quiet) expect(after.fenced).toEqual(before.fenced);
            return after;
          };
          const [first, second, third, fourth, fifth] = weather(world, "quiet", 5);
          // The character starts to move, so the reactions due while it does write no event.
          const warm = new PostgreSqlPlaceJournal(client, { ownerGeneration: generation });
          await clientAct(warm, first!, WALL + 1_000n);
          await dueStep(WALL + 1_005n, "quiet-start", false);

          const journal = new PostgreSqlPlaceJournal(client, { ownerGeneration: generation });
          await clientAct(journal, second!, WALL + 1_010n);
          expect(journal.clockFacts(scope)).toBeDefined();
          // Inside exclusive work: the memory is behind what the step saved, so it goes.
          await journal.exclusive(() => dueStep(WALL + 1_015n, "quiet-alarm", true));
          expect(journal.clockFacts(scope)).toBeUndefined();
          await clientAct(journal, third!, WALL + 1_020n);
          expect(journal.loads).toBe(2);

          // Beside the memory, by another writer: a batch stepped before it is refused as stale and
          // its act stepped again on the place as saved. Nothing of the step is written over.
          const stepped = await dueStep(WALL + 1_025n, "quiet-alarm-again", true);
          const pause = act(world, "quiet-pause", "PauseWorld", { schemaVersion: 1 });
          expect((await submit(provisioned, journal, pause)).value).toMatchObject({
            status: "committed",
          });
          expect(journal.staleBatches).toBe(1);
          expect(journal.loads).toBe(3);
          expect((await stored()).queue).toEqual(stepped.queue);
          // What is saved verifies: a new memory loads it, and a lone act reads it under its locks.
          const fresh = new PostgreSqlPlaceJournal(ownerClient, { ownerGeneration: generation });
          expect((await submit(provisioned, fresh, fourth!)).value).toMatchObject({
            status: "committed",
          });
          expect(
            (await submit(provisioned, fresh.forAct({ alone: true }), fifth!)).value,
          ).toMatchObject({ status: "committed" });
        });
      });
    });
  });

  it("keeps the memory after a lone act only when it rolled back and the place still matches: a lost COMMIT reply drops it", async () => {
    const world = await testWorld();
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const provisioned = await provisionTestWorld(fixture, world, "principal-place");
      const truth = truthOf(fixture);
      const revision = async () =>
        BigInt(await truth("SELECT revision FROM clockgrove.partition_states"));
      const generation = await claim(fixture, provisioned, "owner-a");
      const { target, route } = provisioned.partition;
      const scope = { ...target, spaceId: route.spaceId };
      let losing = false;
      let rollingBack = false;
      await withClient(fixture.environment, async (raw) => {
        // PostgreSQL commits, then the reply is lost; or the act throws before anything commits.
        const client: PostgreSqlClient = {
          query: async (text, values) => {
            if (rollingBack && text.includes("set_config('app.tenant_id'")) {
              // Only the act fails: the check of the saved place after it goes through.
              rollingBack = false;
              throw new Error("fails before COMMIT is sent");
            }
            const result = await raw.query(text, values);
            if (losing && text === "COMMIT") throw new Error("COMMIT reply lost");
            return result;
          },
        };
        const journal = new PostgreSqlPlaceJournal(client, { ownerGeneration: generation });
        const [one, kept, other, two, later, three, four] = weather(world, "lone", 7);
        await submit(provisioned, journal, one!);
        expect(journal.clockFacts(scope)).toBeDefined();
        // An act expecting another revision than the memory's runs alone. It throws before its COMMIT
        // is sent, so it wrote nothing, and nobody else moved the place: the memory stays.
        rollingBack = true;
        const stays = { ...kept!, expected: { partitionRevision: (await revision()) - 1n } };
        await expect(submit(provisioned, journal, stays)).rejects.toThrow("before COMMIT");
        expect(rollingBack).toBe(false);
        expect(await commandCounts(truth, kept!.commandId)).toBe("0|0|0");
        expect(journal.clockFacts(scope)).toBeDefined();
        // Another writer moves the place, so an act expecting the committed revision runs alone.
        const elsewhere = async (command: Act) =>
          withClient(fixture.environment, (on) =>
            executeWorldCommand(commandRequest(provisioned, command), {
              journal: new PostgreSqlWorldCommandJournal(on),
              behavior: provisioned.behavior,
            }),
          );
        await elsewhere(other!);

        // The same failure now finds the saved place moved on, so the memory goes.
        rollingBack = true;
        const rolledBack = { ...two!, expected: { partitionRevision: await revision() } };
        await expect(submit(provisioned, journal, rolledBack)).rejects.toThrow("before COMMIT");
        expect(rollingBack).toBe(false);
        expect(await commandCounts(truth, two!.commandId)).toBe("0|0|0");
        expect(journal.clockFacts(scope)).toBeUndefined();

        // A lone act whose COMMIT reply is lost committed: the memory it found is behind, so it goes.
        await submit(provisioned, journal, two!);
        expect(journal.clockFacts(scope)).toBeDefined();
        await elsewhere(later!);
        losing = true;
        const lost = { ...three!, expected: { partitionRevision: await revision() } };
        await expect(submit(provisioned, journal, lost)).rejects.toThrow("reply lost");
        losing = false;
        expect(await commandCounts(truth, three!.commandId)).not.toBe("0|0|0");
        expect(journal.clockFacts(scope)).toBeUndefined();
        // Its retry gets the committed answer, and the next act commits on a fresh load.
        expect((await submit(provisioned, journal, lost)).value).toMatchObject({
          status: "committed",
        });
        expect((await submit(provisioned, journal, four!)).value).toMatchObject({
          status: "committed",
          revision: String(await revision()),
        });
      });
    });
  });
  it("steps the due work a running clock leaves on its memory and batches it, keeping the memory, with the rows today's path writes", async () => {
    // Decision of 2026-12-23: on a running world each act leaves its characters' reactions due at
    // its own time. A client act that finds them due, and an alarm, step them on the memory.
    const world = await testWorld();
    const WALL = 1_700_000_000_000n;
    const clientActs = weather(world, "running", 10);
    const AGED = 6000;
    /** The same acts and alarms through the place's memory, or through today's path. */
    const run = (fixture: DatabaseFixture, inPlace: boolean) =>
      withClient(fixture.environment, async (ownerClient) => {
        const provisioned = await provisionTestWorld(fixture, world, "principal-place");
        const generation = await claim(fixture, provisioned, "owner-a");
        const { target, route } = provisioned.partition;
        const scope = { ...target, spaceId: route.spaceId };
        // Long-done occurrences: each command that completes one retires up to 100 of them, so more
        // are kept here than all the commands can retire.
        await truthOf(fixture)(
          `INSERT INTO clockgrove.partition_schedules
           SELECT (jsonb_populate_record(r, jsonb_build_object('status', 'done',
                    'schedule_id', 'aged-' || lpad(n::text, 5, '0'), 'completed_by_command_id', 'aged',
                    'updated_at', now() - interval '91 days' - n * interval '1 second'))).*
             FROM (SELECT s AS r FROM clockgrove.partition_schedules s
                    ORDER BY s.schedule_id LIMIT 1) AS one, generate_series(1, ${AGED}) AS n;
           SELECT 'aged'`,
        );
        const lone = new PostgreSqlWorldCommandJournal(ownerClient);
        await submit(provisioned, lone, {
          ...act(world, "running-policy", "SetClockPolicy", {
            schemaVersion: 1,
            simulationMillisecondsPerWallMillisecond: 1,
            catchUpCapMs: 1_000_000n,
          }),
        });
        await submit(
          provisioned,
          lone,
          act(world, "running-resume", "ResumeWorld", { schemaVersion: 1 }),
        );
        return withClient(fixture.environment, async (raw) => {
          const { client, statements } = recording(raw);
          const journal = new PostgreSqlPlaceJournal(client, { ownerGeneration: generation });
          const place = inPlace ? { journal } : undefined;
          const owner = new PostgreSqlCommandOwner(ownerClient) as unknown as PlaceClock;
          const answers: unknown[] = [];
          const clientAct = async (command: Act, wall: bigint) => {
            const request = commandRequest(provisioned, command);
            answers.push(
              await owner.withEarnedClock(
                scope,
                () => wall,
                generation,
                undefined,
                place,
                (clock) =>
                  executeWorldCommand(
                    clock?.earned === undefined ? request : { ...request, runAt: clock.earned },
                    {
                      journal: place
                        ? journal.forAct({}, clock?.policyVersion)
                        : new PostgreSqlWorldCommandJournal(
                            ownerClient,
                            undefined,
                            {},
                            undefined,
                            undefined,
                            clock?.policyVersion,
                            generation,
                          ),
                      behavior: provisioned.behavior,
                    },
                  ),
              ),
            );
          };
          const alarm = async (wall: bigint, id: string) => {
            const plan = await owner.clockAlarmPlan(scope, wall, generation, place?.journal);
            for (let attempt = 0; attempt < 4; attempt += 1) {
              const step = await owner.advanceClock(
                scope,
                wall,
                {
                  activationId: id,
                  policyVersion: plan.policyVersion,
                  admit: attempt === 0,
                  ownerGeneration: generation,
                },
                place,
              );
              answers.push(step.commands);
              if (step.status !== "advanced") break;
            }
          };
          for (const [index, command] of clientActs.entries()) {
            await clientAct(command, WALL + 1_000n * BigInt(index + 1));
            if (index === 4) await alarm(WALL + 5_500n, "running-alarm");
          }
          await alarm(WALL + 60_000n, "running-late-alarm");
          return {
            answers,
            loads: statements.filter((text) => text.includes(LOAD)).length,
            lone: statements.filter((text) => text.includes("begin_command")).length,
            rollbacks: statements.filter((text) => /^\s*ROLLBACK/iu.test(text)).length,
            acts: journal.actsWritten,
            batches: journal.batchesWritten,
          };
        });
      });
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      await withDisposableDatabase(async (expectedFixture: DatabaseFixture) => {
        await applyMigrations(expectedFixture.tools, expectedFixture.environment);
        const got = await run(fixture, true);
        const want = await run(expectedFixture, false);
        // The place was read once and never dropped: every due step and act went into a batch.
        // An act that meets a boundary steps it on the memory too: nothing ran alone.
        expect(got.loads).toBe(1);
        expect(got.lone).toBe(0);
        expect(got.rollbacks).toBe(0);
        expect(got.acts).toBeGreaterThan(clientActs.length);
        expect(want.acts).toBe(0);
        expect(untimed(got.answers)).toBe(untimed(want.answers));
        const rows = JSON.parse(await canonicalRows(truthOf(fixture)));
        const expected = JSON.parse(await canonicalRows(truthOf(expectedFixture)));
        expect(untimed(rows)).toBe(untimed(expected));
        // Of the long-done occurrences some are left, and some batch retired for more than one act.
        const aged = Number(
          await truthOf(fixture)(
            "SELECT count(*) FROM clockgrove.partition_schedules WHERE completed_by_command_id = 'aged'",
          ),
        );
        expect(aged).toBeGreaterThan(0);
        expect(AGED - aged).toBeGreaterThan(got.batches * 100);
      });
    });
  });
  it("keeps the loading act's lookups, frees an exact retry's lane, leaves a reused ID to committed rows, and plans alarms from what is committed", async () => {
    const world = await testWorld();
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      await applyMigrations(fixture.tools, fixture.environment);
      const provisioned = await provisionTestWorld(fixture, world, "principal-place");
      const truth = truthOf(fixture);
      const revision = async () =>
        BigInt(await truth("SELECT revision FROM clockgrove.partition_states"));
      const generation = await claim(fixture, provisioned, "owner-a");
      const scope = {
        ...provisioned.partition.target,
        spaceId: provisioned.partition.route.spaceId,
      };
      let gate = Promise.withResolvers<void>();
      gate.resolve();
      let fail = false;
      await withClient(fixture.environment, async (client) => {
        const journal = new PostgreSqlPlaceJournal(client, {
          ownerGeneration: generation,
          testHooks: { beforeWrite: () => gate.promise, failBeforeCommit: () => fail },
        });
        const pause = () => new Promise((resolve) => setTimeout(resolve, 50));
        const steppedSubmit = (command: Act, stepped?: () => void) =>
          executeWorldCommand(commandRequest(provisioned, command), {
            journal: journal.forAct(stepped === undefined ? {} : { stepped }),
            behavior: provisioned.behavior,
          });
        const [loading, written, queued, failing, last] = weather(world, "lookups", 5);

        // A lookup the loading act makes before the memory exists is kept by the memory it loads.
        let reads = 0;
        const lookup = () => {
          reads += 1;
          return Promise.resolve("route");
        };
        expect(await journal.remember("route", lookup)).toBe("route");
        await submit(provisioned, journal, loading!);
        expect(await journal.remember("route", lookup)).toBe("route");
        expect(reads).toBe(1);

        // An exact retry of an act waiting for its batch frees its lane as that act did.
        gate = Promise.withResolvers<void>();
        const front = submit(provisioned, journal, written!);
        await pause();
        let queuedSteps = 0;
        const waiting = steppedSubmit(queued!, () => {
          queuedSteps += 1;
        });
        await pause();
        let retrySteps = 0;
        const retry = steppedSubmit(queued!, () => {
          retrySteps += 1;
        });
        await pause();
        expect({ queuedSteps, retrySteps }).toEqual({ queuedSteps: 1, retrySteps: 1 });

        // While acts wait for their write, the alarm covers what is committed: memory is ahead.
        const stepped = journal.clockFacts(scope)!;
        const alarm = journal.alarmFacts(scope)![0]!;
        expect(alarm.revision).toBe(await revision());
        expect(stepped.revision).toBeGreaterThan(alarm.revision);
        for (const due of [stepped.nextDueAt, alarm.nextDueAt])
          if (due !== null) expect(alarm.nextDueAt).toBeLessThanOrEqual(due);
        gate.resolve();
        await front;
        expect(untimed(await retry)).toBe(untimed(await waiting));

        // Other bytes under the ID of an act whose write then fails: no refusal before that write
        // settles, and then the committed rows, which never took the ID, commit it.
        gate = Promise.withResolvers<void>();
        const doomed = submit(provisioned, journal, failing!).catch((error: unknown) => error);
        await pause();
        let settled = false;
        const reused = submit(provisioned, journal, {
          ...failing!,
          payload: { schemaVersion: 2, rainIntensity: 7 },
        }).finally(() => {
          settled = true;
        });
        await pause();
        expect(settled).toBe(false);
        fail = true;
        gate.resolve();
        expect(await doomed).toBeInstanceOf(Error);
        fail = false;
        expect((await reused).value).toMatchObject({ status: "committed" });
        expect((await submit(provisioned, journal, last!)).value).toMatchObject({
          status: "committed",
        });
      });
    });
  });
});
