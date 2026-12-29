// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 11
// test-claim: Finishes an accepted continuation after cap reduction without admitting its target
//   again, answers acts on a running clock in a world with a water holder, steps an act again with
//   the boundary it met when their write fails, answers a retry from its receipt before any
//   boundary is written or the retry is refused for time, writes a due step with the act that
//   follows it, does not charge an act for held steps dropped before they were written, and writes
//   held steps before it refuses an act for time
import {
  continuationCommand,
  executeWorldCommand,
  InMemoryRuntimeMetrics,
  JournalRevisionConflictError,
  type WorldCommandJournal,
  type WorldCommandResult,
  WorldTimeWorkPendingError,
} from "@clockgrove/application";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type PostgreSqlClient,
  PostgreSqlPlaceJournal,
  type PostgreSqlPlaceJournalTestHooks,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { expect, it, vi } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { PostgreSqlCommandOwner, type WorldCommandInput } from "../src/world-commands.js";
import { trustedTestContext } from "./trusted-context.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  kernelModel,
  provisionTestWorld,
  publicState,
  pureStep,
  stateHash,
  testWorld,
  truthOf,
  withAdmissionInsertFailure,
  withClient,
} from "./world-fixture.js";

it("finishes an immutable accepted continuation after cap reduction without admitting its target again", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld();
    const provisioned = await provisionTestWorld(fixture, world, "principal-continuation-clock");
    const scope = { ...provisioned.partition.target, spaceId: provisioned.partition.route.spaceId };
    const truth = truthOf(fixture);
    await withClient(fixture.environment, async (client) => {
      const journal = new PostgreSqlWorldCommandJournal(client);
      const ports = { journal, behavior: provisioned.behavior };
      const metrics = new InMemoryRuntimeMetrics();
      const owner = new PostgreSqlCommandOwner(client, metrics);
      const origin = advanceCommand(world, "accepted-before-cap-reduction", 1_200_000n, null, {
        maxInputs: 1,
        maxEvents: 256,
      });
      const model = kernelModel(world);
      let expected = pureStep(world, model, origin);
      const accepted = await executeWorldCommand(commandRequest(provisioned, origin), ports);
      expect(accepted.value).toMatchObject({ status: "committed", complete: false });
      const before = await owner.reader.hydrate(provisioned.authorization, scope);
      if (before.continuation === undefined) throw new Error("expected accepted continuation");
      expect(before.document.state).toEqual(publicState(expected.state));
      expect(before.document.randomState).toEqual(model.random);
      expect(before.continuation.record.continuation).toEqual(expected.continuation);
      expect(before.continuation.record.originCommand).toEqual(origin);
      expect(before.continuation.record.continuation.targetTime).toBe(1_200_000n);
      const configure = {
        ...advanceCommand(world, "reduce-admission-cap", 0n, null),
        type: "SetClockPolicy",
        payload: {
          schemaVersion: 1,
          simulationMillisecondsPerWallMillisecond: 1,
          catchUpCapMs: 1n,
        },
      };
      await executeWorldCommand(
        { ...commandRequest(provisioned, configure), trustedWallTime: () => 1000n },
        ports,
      );
      const reduced = await owner.reader.hydrate(provisioned.authorization, scope);
      expect(reduced.continuation).toEqual(before.continuation);
      expect(reduced.document).toEqual(before.document);
      const resume = {
        ...configure,
        commandId: advanceCommand(world, "resume-admitted", 0n, null).commandId,
        type: "ResumeWorld",
        payload: { schemaVersion: 1 },
      };
      await executeWorldCommand(
        { ...commandRequest(provisioned, resume), trustedWallTime: () => 1000n },
        ports,
      );
      const activation = {
        activationId: "continuation-activation",
        policyVersion: 2n,
        admit: true,
      };
      let chunks = 0;
      for (; chunks < 64; chunks++) {
        const state = await owner.reader.hydrate(provisioned.authorization, scope);
        if (state.continuation === undefined) break;
        expect(state.continuation.record.originCommand).toEqual(origin);
        expect(state.continuation.record.continuation.targetTime).toBe(1_200_000n);
        const next = continuationCommand(state.continuation.commandId, state.continuation.record);
        expected = pureStep(world, model, next, origin, expected.continuation);
        const result = await owner.advanceClock(scope, 1001n, {
          ...activation,
          admit: chunks === 0,
        });
        expect(result.status).toBe("pending");
        expect(result.commands.map((command) => command.outcome)).toEqual(["committed"]);
        expect(result.commands.map((command) => command.commandId)).toEqual([next.commandId]);
        const afterChunk = await owner.reader.hydrate(provisioned.authorization, scope);
        expect(afterChunk.document.state).toEqual(publicState(expected.state));
        expect(afterChunk.document.randomState).toEqual(model.random);
        expect(afterChunk.continuation?.record.continuation).toEqual(expected.continuation);
        expect(afterChunk.continuation?.record.attribution).toEqual(
          expected.complete ? undefined : before.continuation.record.attribution,
        );
        if (chunks === 0) {
          expect(afterChunk.document.state.simulationTime).toBe(160100n);
          expect(
            await truth("SELECT clock_admitted_horizon FROM clockgrove.partition_states"),
          ).toBe("100121");
          await withAdmissionInsertFailure(truth, async () => {
            await expect(
              owner.advanceClock(scope, 1_000_000n, {
                ...activation,
                activationId: "interrupted-next-activation",
              }),
            ).rejects.toMatchObject({ code: "XX998" });
          });
          expect(await owner.reader.hydrate(provisioned.authorization, scope)).toEqual(afterChunk);
          expect(
            await truth("SELECT clock_admitted_horizon FROM clockgrove.partition_states"),
          ).toBe("100121");
          expect(
            await truth("SELECT count(*) || '|' || sum(admitted) FROM clockgrove.clock_admissions"),
          ).toBe("1|1");
          expect(
            await truth(
              "SELECT count(*) FROM clockgrove.clock_admissions WHERE activation_id='interrupted-next-activation'",
            ),
          ).toBe("0");
        }
      }
      const completed = await owner.reader.hydrate(provisioned.authorization, scope);
      expect(expected.complete).toBe(true);
      expect(completed.continuation).toBeUndefined();
      expect(await stateHash(completed.document.state)).toBe(await stateHash(expected.state));
      expect(completed.document.state.simulationTime).toBe(1_200_000n);
      expect(await truth("SELECT count(*) FROM clockgrove.clock_admissions")).toBe("1");
      expect(
        await truth(
          "SELECT string_agg(DISTINCT inputs->>'principalId', ',') FROM clockgrove.authority_decisions WHERE command_id LIKE 'trusted:continue:%'",
        ),
      ).toBe(`system:world:${world.birth.world.worldId}`);
      const pause = {
        ...resume,
        commandId: advanceCommand(world, "pause-completed", 0n, null).commandId,
        type: "PauseWorld",
      };
      await executeWorldCommand(
        { ...commandRequest(provisioned, pause), trustedWallTime: () => 1001n },
        ports,
      );
      await expect(owner.advanceClock(scope, 1001n, activation)).rejects.toEqual(
        new JournalRevisionConflictError("clock-policy", 2n, 3n),
      );
      // The activation's own policy check refused it before any journal transaction.
      const conflicts = metrics.points.filter(({ name }) => name === "autonomous_conflicts");
      expect(conflicts.map(({ label }) => label)).toEqual(["clock-policy"]);
      expect(await owner.advanceClock(scope, 2000n)).toEqual({ status: "idle", commands: [] });
      expect((await owner.reader.hydrate(provisioned.authorization, scope)).document).toEqual(
        completed.document,
      );
    });
  });
}, 60_000);

/** A running world, by default with a water holder, whose wall time moves on every read, and its place's journal. */
async function movingClock(
  testHooks: PostgreSqlPlaceJournalTestHooks,
  work: (world: {
    client: PostgreSqlClient;
    fixture: DatabaseFixture;
    journal: PostgreSqlPlaceJournal;
    submit: (
      id: string,
      inPlace: boolean,
      type?: string,
      expected?: bigint,
    ) => Promise<WorldCommandResult["value"]>;
    /** The committed partition revision, as a client would name it. */
    revision: () => Promise<bigint>;
    /** One act straight to `journal`, at the stored time. */
    act: (journal: WorldCommandJournal, id: string) => Promise<WorldCommandResult>;
    owner: PostgreSqlCommandOwner;
    elapse: (ms: bigint) => void;
  }) => Promise<void>,
  worldName = "fixture/reference",
) {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld(worldName);
    const provisioned = await provisionTestWorld(fixture, world, "principal-moving-clock");
    const { authorization, partition } = provisioned;
    const scope = { ...partition.target, spaceId: partition.route.spaceId };
    // Each act's own weather, so each leaves an event.
    const rain = (id: string) => ({ schemaVersion: 2, rainIntensity: 1000 + id.length * 100 });
    await withClient(fixture.environment, async (client) => {
      const owner = new PostgreSqlCommandOwner(client);
      const generation = await owner.claimClockOwner(
        scope,
        "moving-clock",
        await owner.clockOwnerGeneration(scope),
      );
      const journal = new PostgreSqlPlaceJournal(client, {
        ownerGeneration: generation,
        testHooks,
      });
      let wall = 1000n;
      await work({
        client,
        fixture,
        journal,
        owner,
        elapse: (ms) => {
          wall += ms;
        },
        revision: () => owner.reader.revision(authorization, scope),
        submit: async (id, inPlace, type = "world.weather.set", expected) => {
          const payload = type === "ResumeWorld" ? { schemaVersion: 1 } : rain(id);
          const input = {
            scope,
            command: { ...advanceCommand(world, id, 0n, expected ?? null), type, payload },
            epochs: { routingEpoch: 0n, authorityEpoch: 0n },
            ...(type === "ResumeWorld" ? { clockCommand: { type, schemaVersion: 1 } } : {}),
          } as WorldCommandInput;
          const context = constructTrustedExecutionContext({
            ...trustedTestContext(),
            ...scope,
            ...authorization,
            worldMembershipId: "moving-clock",
            grants: ["runtime:world-command", "runtime:world-clock"],
          });
          const now = () => (wall += 25n);
          const place = inPlace ? { journal } : undefined;
          return (await owner.submit(input, context, now, generation, place)).value;
        },
        act: (to, id) =>
          executeWorldCommand(
            commandRequest(provisioned, {
              ...advanceCommand(world, id, 0n, null),
              type: "world.weather.set",
              payload: rain(id),
            }),
            { journal: to, behavior: provisioned.behavior },
          ),
      });
    });
  });
}

/** Each act that left events, in commit order, with the time it ran at. */
const timeline = async (fixture: DatabaseFixture) =>
  JSON.parse(
    await truthOf(fixture)(`SELECT json_agg(json_build_array(command_id, at) ORDER BY first)
      FROM (SELECT command_id, max(simulation_time)::text AS at, min(journal_position) AS first
              FROM clockgrove.events
             WHERE command_id NOT LIKE 'trusted:world-provisioning:%' GROUP BY command_id) AS acts`),
  ) as [string, string][];

it("answers an act on a running clock whose wall time moves on every read, in a world with a water holder", async () => {
  await movingClock({}, async ({ submit }) => {
    await submit("resume", false, "ResumeWorld");
    expect(await submit("alone", false)).toMatchObject({ status: "committed" });
    expect(await submit("in-place", true)).toMatchObject({ status: "committed" });
  });
}, 60_000);

it("steps an act and the boundary it met again together when their write fails", async () => {
  let overtake: (() => Promise<unknown>) | undefined;
  const beforeWrite = async (ids: readonly string[]) => {
    if (!ids.includes("overtaken")) return;
    const other = overtake;
    overtake = undefined;
    await other?.();
  };
  await movingClock({ beforeWrite }, async ({ fixture, submit, act }) => {
    await submit("resume", false, "ResumeWorld");
    await submit("loading", true);
    overtake = () =>
      withClient(fixture.environment, (other) =>
        act(new PostgreSqlWorldCommandJournal(other), "other"),
      );
    expect(await submit("overtaken", true)).toMatchObject({ status: "committed" });
    expect(overtake).toBeUndefined();
    const written = await timeline(fixture);
    // The other writer's act stood at the stored time. This one still runs at the time it earned,
    // behind the reaction that act left due and its own boundary.
    const from = written.findIndex(([id]) => id === "other");
    const [other, reaction, boundary, overtaken, ...rest] = written.slice(from);
    expect(rest).toEqual([]);
    expect(reaction![1]).toBe(other![1]);
    expect(boundary![0]).toMatch(/:lazy$/u);
    expect(overtaken).toEqual(["overtaken", boundary![1]]);
    expect(BigInt(boundary![1])).toBeGreaterThan(BigInt(other![1]));
  });
}, 60_000);

it("answers a retry whose answer was lost from its receipt, and writes no boundary for it", async () => {
  await movingClock({}, async ({ fixture, submit }) => {
    await submit("resume", false, "ResumeWorld");
    const first = await submit("answered", true);
    expect(first).toMatchObject({ status: "committed" });
    const written = await timeline(fixture);
    // Time has passed since, with another boundary in it.
    expect(await submit("answered", true)).toEqual(first);
    expect(await timeline(fixture)).toEqual(written);
  });
}, 60_000);

it("looks for an act's receipt before refusing it for time, and keeps the place's memory", async () => {
  await movingClock({}, async ({ journal, submit }) => {
    await submit("resume", false, "ResumeWorld");
    const first = await submit("answered", true);
    // Every reading of the host's clock is 600 ms on: one due step spends an act's time.
    let elapsed = 0;
    let loads = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (elapsed += 600));
    try {
      expect(await submit("answered", true)).toEqual(first);
      await submit("next", true).catch(() => undefined);
      loads = journal.loads;
      await expect(submit("refused", true)).rejects.toThrow("world is catching up");
    } finally {
      clock.mockRestore();
    }
    expect(await submit("refused", true)).toMatchObject({ status: "committed" });
    expect(journal.loads).toBe(loads);
  });
}, 60_000);

it("writes a due step with the act that follows it, however long that act takes, or once released", async () => {
  const batches: (readonly string[])[] = [];
  const gate = Promise.withResolvers<void>();
  const beforeWrite = async (ids: readonly string[]) => {
    batches.push(ids);
    await gate.promise;
  };
  await movingClock({ beforeWrite }, async ({ client, journal, act }) => {
    const step = async (id: string, group: { speculative: boolean }) => {
      const stepped = Promise.withResolvers<void>();
      const options = { group, followed: true, stepped: () => stepped.resolve() };
      const answer = act(journal.forAct(options), id);
      await stepped.promise;
      return answer.then.bind(answer);
    };
    const front = act(journal, "front");
    await expect.poll(() => batches.length).toBe(1);
    const group = { speculative: false };
    const due = await step("due", group);
    gate.resolve();
    await front;
    // The write before it is done and its act still looks something up.
    await client.query("SELECT 1");
    expect(batches).toEqual([["front"]]);
    await act(journal.forAct({ group }), "follower");
    await due(() => undefined);
    const refused = { speculative: false };
    const unfollowed = await step("unfollowed", refused);
    await client.query("SELECT 1");
    expect(batches).toEqual([["front"], ["due", "follower"]]);
    journal.release(refused);
    await unfollowed(() => undefined);
    expect(batches.at(-1)).toEqual(["unfollowed"]);
  });
}, 60_000);

/** Due steps on record. */
const dueSteps = async (fixture: DatabaseFixture) =>
  Number(
    await truthOf(fixture)(
      "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'trusted:advance:%'",
    ),
  );

/** Time in which seven due steps, one less than the limit, fall due in the fixture world. */
const SEVEN_STEPS_MS = 390_000n;

it("does not charge an act for held due steps dropped because a boundary did not finish in memory", async () => {
  await movingClock(
    {},
    async ({ fixture, owner, submit, elapse }) => {
      await submit("resume", false, "ResumeWorld");
      const first = await submit("answered", true);
      type Turn = { group?: { speculative: boolean } };
      const inner = owner as unknown as {
        submitAt: (...args: unknown[]) => Promise<unknown>;
        dueWorkInPlace: (...args: unknown[]) => Promise<unknown>;
      };
      const { submitAt, dueWorkInPlace } = inner;
      const held: number[] = [];
      let stepped = 0;
      let faulty = false;
      // While `faulty`, every act on the memory meets a boundary, whose advance stops just short of earned time.
      vi.spyOn(inner, "submitAt").mockImplementation(async (...args) => {
        const turn = (args[8] as { turn?: Turn } | undefined)?.turn;
        const run = args[4] as { earned?: bigint } | undefined;
        if (faulty && turn?.group && run?.earned !== undefined)
          throw new WorldTimeWorkPendingError(run.earned);
        return submitAt.apply(owner, args);
      });
      vi.spyOn(inner, "dueWorkInPlace").mockImplementation((...args) => {
        if (faulty && args[5] === true) {
          held.push(stepped);
          args[3] = (args[3] as bigint) - 1n;
        } else stepped += 1;
        return dueWorkInPlace.apply(owner, args);
      });
      const late = async (id: string) => {
        // An act that ran alone left no memory: this one loads it, and leaves the place current.
        faulty = false;
        expect(await submit(`loads-${id}-${held.length}`, true)).toMatchObject({
          status: "committed",
        });
        elapse(SEVEN_STEPS_MS);
        stepped = 0;
        const before = await dueSteps(fixture);
        faulty = true;
        const answer = await submit(id, true).catch((error: unknown) => error);
        return { answer, written: (await dueSteps(fixture)) - before };
      };
      expect((await late("answered")).answer).toEqual(first);
      expect(held).toEqual([7]);
      const fresh = await late("new");
      expect(fresh.answer).toMatchObject({ status: "committed" });
      expect(fresh.written).toBeGreaterThanOrEqual(7);
      expect(held).toEqual([7, 7]);

      // The same on a host where PostgreSQL steps spend the act's time after the first.
      const catchUp = vi.spyOn(owner, "catchUpToEarned");
      const alone = PostgreSqlCommandOwner.prototype.catchUpToEarned;
      // From the process's own clock: one that starts lower runs backwards, and owes the act time.
      let elapsed = performance.now();
      let clock: { mockRestore: () => void } | undefined;
      catchUp.mockImplementation((...args) => {
        if (faulty)
          clock ??= vi.spyOn(performance, "now").mockImplementation(() => (elapsed += 600));
        return alone.apply(owner, args);
      });
      try {
        const retried = await late("answered");
        expect(retried.answer).toEqual(first);
        expect(retried.written).toBeGreaterThanOrEqual(1);
        clock?.mockRestore();
        clock = undefined;
        const refused = await late("refused");
        expect(refused.answer).toMatchObject({ message: "world is catching up" });
        expect(refused.written).toBeGreaterThanOrEqual(1);
        expect(held).toEqual([7, 7, 7, 7]);
      } finally {
        clock?.mockRestore();
      }
    },
    "fixture",
  );
}, 60_000);

it("writes the held due steps before a refusal for time, and answers a retry from its receipt instead", async () => {
  await movingClock(
    {},
    async ({ fixture, submit, elapse, revision }) => {
      await submit("resume", false, "ResumeWorld");
      const first = await submit("answered", true);
      elapse(10n * SEVEN_STEPS_MS);
      for (const id of ["refused", "answered"]) {
        const before = await dueSteps(fixture);
        const answer = await submit(id, true).catch((error: unknown) => error);
        if (id === "answered") expect(answer).toEqual(first);
        else expect(answer).toMatchObject({ message: "world is catching up" });
        expect((await dueSteps(fixture)) - before).toBe(8);
      }
      // The steps written for it move the place past the revision a fresh act names: still a refusal
      // for time, not a conflict.
      const current = await revision();
      const before = await dueSteps(fixture);
      await expect(submit("current", true, undefined, current)).rejects.toThrow(
        "world is catching up",
      );
      expect((await dueSteps(fixture)) - before).toBe(8);
      expect(await revision()).toBeGreaterThan(current);
    },
    "fixture",
  );
}, 60_000);
