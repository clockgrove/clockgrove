import {
  continuationCommand,
  executeWorldCommand,
  InMemoryRuntimeMetrics,
  JournalRevisionConflictError,
  type WorldCommandJournal,
  type WorldCommandResult,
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

/** A running world with a water holder, whose wall time moves on every read, and its place's journal. */
async function movingClock(
  testHooks: PostgreSqlPlaceJournalTestHooks,
  work: (world: {
    client: PostgreSqlClient;
    fixture: DatabaseFixture;
    journal: PostgreSqlPlaceJournal;
    submit: (id: string, inPlace: boolean, type?: string) => Promise<WorldCommandResult["value"]>;
    /** One act straight to `journal`, at the stored time. */
    act: (journal: WorldCommandJournal, id: string) => Promise<WorldCommandResult>;
  }) => Promise<void>,
) {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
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
        submit: async (id, inPlace, type = "world.weather.set") => {
          const payload = type === "ResumeWorld" ? { schemaVersion: 1 } : rain(id);
          const input = {
            scope,
            command: { ...advanceCommand(world, id, 0n, null), type, payload },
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
