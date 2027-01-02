// test-tier: 0
// test-seconds: 0
// test-claim: Limits each activation to four attempts and admits horizon once under its captured
//   policy

import {
  AuthorizationRefusedError,
  createTimelineClockPolicy,
  decodeClockCommand,
  InMemoryRuntimeMetrics,
  JournalRevisionConflictError,
} from "@clockgrove/application";
import { decodeCommandEnvelope, decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { type ClockOwnerState, PostgreSqlOwnerPlacements } from "@clockgrove/persistence";
import { afterEach, expect, it, vi } from "vitest";
import { type DurableObjectState, SpaceDO } from "../src/cloudflare-adapters.js";
import type { RuntimeEnvironment } from "../src/cloudflare-entry.js";
import { runtimeRouteName, stableRuntimeRouteName } from "../src/routing.js";
import { RuntimeRouteKeyMismatchError } from "../src/types.js";
import {
  type PostgreSqlCommandOwner,
  type VisitorLook,
  WorldCatchingUpError,
  type WorldCommandInput,
} from "../src/world-commands.js";
import { trustedTestContext } from "./trusted-context.js";

const clock = vi.hoisted(() => ({
  plan: vi.fn<PostgreSqlCommandOwner["clockAlarmPlan"]>(),
  advance: vi.fn<PostgreSqlCommandOwner["advanceClock"]>(),
  submit: vi.fn<PostgreSqlCommandOwner["submit"]>(),
  claim: vi.fn<PostgreSqlCommandOwner["claimClockOwner"]>(),
  observe: vi.fn<PostgreSqlCommandOwner["clockOwnerGeneration"]>(),
  resume: vi.fn<PostgreSqlCommandOwner["resume"]>(),
  unattended: vi.fn<PostgreSqlCommandOwner["unattended"]>(async () => null),
  catchUp: vi.fn<PostgreSqlCommandOwner["catchUpToEarned"]>(),
  live: vi.fn<PostgreSqlCommandOwner["livePlayed"]>(),
  look: vi.fn<(...args: Parameters<PostgreSqlCommandOwner["look"]>) => Promise<VisitorLook>>(),
  snapshotAttendance: vi.fn<() => boolean | null>(() => null),
  pace: vi.fn<PostgreSqlCommandOwner["setPlaceSpeed"]>(),
  reader: { clockOwner: vi.fn<PostgreSqlCommandOwner["reader"]["clockOwner"]>() },
}));
vi.mock("../src/cloudflare-entry.js", () => ({
  // The in-memory clock owner has no caller connection to detach.
  outsidePlaySession: <T>(work: () => T) => work(),
  withCommandOwner: async (
    _connection: string,
    operation: (owner: {
      clockAlarmPlan: typeof clock.plan;
      advanceClock: typeof clock.advance;
      submit: typeof clock.submit;
      claimClockOwner: typeof clock.claim;
      clockOwnerGeneration: typeof clock.observe;
      resume: typeof clock.resume;
      unattended: typeof clock.unattended;
      catchUpToEarned: typeof clock.catchUp;
      livePlayed: typeof clock.live;
      look: PostgreSqlCommandOwner["look"];
      setPlaceSpeed: typeof clock.pace;
      reader: typeof clock.reader;
      waitingActs(): Promise<{ read(): Promise<{ waiting: []; refused: [] }> }>;
    }) => Promise<unknown>,
  ) =>
    operation({
      clockAlarmPlan: clock.plan,
      advanceClock: clock.advance,
      submit: clock.submit,
      claimClockOwner: clock.claim,
      clockOwnerGeneration: clock.observe,
      resume: clock.resume,
      unattended: clock.unattended,
      catchUpToEarned: clock.catchUp,
      livePlayed: clock.live,
      look: async (scope, context, kept, play, onSeen, defer) => {
        const pending = defer?.({
          unattended: clock.snapshotAttendance(),
          sealedDeadline: undefined,
        });
        return pending === undefined ? clock.look(scope, context, kept, play, onSeen) : pending;
      },
      setPlaceSpeed: clock.pace,
      reader: clock.reader,
      waitingActs: async () => ({ read: async () => ({ waiting: [], refused: [] }) }),
    }),
  runtimeConnection: () => (work: (client: unknown) => unknown) => work({}),
  ruleExecutionEnabled: () => true,
  durableObject: (_env: unknown, objects: { get(id: unknown): unknown }, name: string) =>
    objects.get(name),
  composeRuntime: vi.fn(),
  runtimeLogger: () => ({ log: vi.fn() }),
  worldReactionNotifier: vi.fn(),
}));
const scope = {
  tenantId: decodeOpaqueId("alarm-tenant", "TenantId"),
  worldId: decodeOpaqueId("alarm-world", "WorldId"),
  timelineId: decodeOpaqueId("alarm-timeline", "TimelineId"),
  spaceId: decodeOpaqueId("alarm-space", "SpaceId"),
};
const context = constructTrustedExecutionContext({
  ...trustedTestContext(),
  ...scope,
  worldMembershipId: decodeOpaqueId("alarm-membership", "WorldMembershipId"),
  grants: ["runtime:world-command", "runtime:world-clock"].map((grant) =>
    decodeOpaqueId(grant, "GrantRef"),
  ),
});
const namespace = {
  idFromName: (name: string) => ({ name, toString: () => name }),
  get: () => {
    throw new Error("unused namespace");
  },
};
const queue = { send: async () => undefined };
const workflow = { create: async () => undefined };
const lifecycleWorkflow = {
  ...workflow,
  createBatch: async () => [],
  get: async () => ({
    status: async () => ({ status: "complete" }),
    terminate: async () => undefined,
    restart: async () => undefined,
  }),
};
const environment: RuntimeEnvironment = {
  WORLD_DO: namespace,
  SPACE_DO: namespace,
  ACTOR_AGENT_DO: namespace,
  WORLD_REACTIONS_QUEUE: queue,
  COGNITIVE_INDEXING_QUEUE: { ...queue, sendBatch: async () => undefined },
  EXTERNAL_EFFECTS_QUEUE: queue,
  WORLD_PROVISIONING_WORKFLOW: lifecycleWorkflow,
  WORLD_READINESS_WORKFLOW: lifecycleWorkflow,
  WORLD_PACK_UPGRADE_WORKFLOW: workflow,
  INGESTION_WORKFLOW: lifecycleWorkflow,
  AUTHORING_WORKFLOW: workflow,
  AGENT_JOB_WORKFLOW: workflow,
  TRANSFER_RECOVERY_WORKFLOW: workflow,
  WORLD_REACTIONS_QUEUE_NAME: "reactions",
  COGNITIVE_INDEXING_QUEUE_NAME: "indexing",
  EXTERNAL_EFFECTS_QUEUE_NAME: "effects",
};
async function alarmFixture(
  activation?: Readonly<{ id: string; policyVersion: bigint; ownerGeneration: bigint }>,
) {
  const name = await stableRuntimeRouteName("space", Object.values(scope));
  const stateStorage: DurableObjectState["storage"] = {
    get: async <T>(_key: string): Promise<T | undefined> => undefined,
    put: async <T>(_key: string, _value: T): Promise<void> => undefined,
    delete: async () => false,
    getAlarm: async () => null,
    setAlarm: async () => undefined,
    deleteAlarm: async () => undefined,
    list: async () => new Map(),
    sync: async () => undefined,
    transaction: async (operation) => operation(stateStorage),
  };
  const storage = {
    get: vi.spyOn(stateStorage, "get"),
    put: vi.spyOn(stateStorage, "put"),
    getAlarm: vi.spyOn(stateStorage, "getAlarm"),
    setAlarm: vi.spyOn(stateStorage, "setAlarm"),
    deleteAlarm: vi.spyOn(stateStorage, "deleteAlarm"),
  };
  vi.spyOn(crypto, "randomUUID").mockReturnValue("123e4567-e89b-42d3-a456-426614174000");
  // The scope and the interrupted activation occupy separate durable storage keys.
  storage.get.mockImplementation(async (key) =>
    key === "clock-alarm-generation"
      ? 1n
      : key === "clock-alarm-scope"
        ? scope
        : key === "clock-alarm-activation"
          ? activation
          : undefined,
  );
  clock.claim.mockResolvedValue(1n);
  clock.observe.mockResolvedValue(0n);
  clock.plan.mockResolvedValue({ policyVersion: 7n, nextAlarmAt: 12345 });
  clock.advance.mockResolvedValue({ status: "advanced", commands: [] });
  clock.reader.clockOwner.mockResolvedValue(undefined);
  const state: DurableObjectState = {
    id: namespace.idFromName(name),
    storage: stateStorage,
    blockConcurrencyWhile: (operation) => operation(),
    waitUntil: vi.fn(),
    abort: vi.fn(),
  };
  return { owner: new SpaceDO(state, environment), storage, state };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("limits each activation to four attempts and admits horizon once under its captured policy", async () => {
  const { owner, storage } = await alarmFixture();
  await owner.alarm();
  expect(clock.advance.mock.calls.map((call) => call[2])).toEqual([
    {
      activationId: "123e4567-e89b-42d3-a456-426614174000",
      policyVersion: 7n,
      ownerGeneration: 1n,
      admit: true,
    },
    {
      activationId: "123e4567-e89b-42d3-a456-426614174000",
      policyVersion: 7n,
      ownerGeneration: 1n,
      admit: false,
    },
    {
      activationId: "123e4567-e89b-42d3-a456-426614174000",
      policyVersion: 7n,
      ownerGeneration: 1n,
      admit: false,
    },
    {
      activationId: "123e4567-e89b-42d3-a456-426614174000",
      policyVersion: 7n,
      ownerGeneration: 1n,
      admit: false,
    },
  ]);
  expect(storage.put.mock.calls[2]).toEqual([
    "clock-alarm-activation",
    {
      id: "123e4567-e89b-42d3-a456-426614174000",
      policyVersion: 7n,
      ownerGeneration: 1n,
    },
  ]);
  expect(storage.setAlarm.mock.calls.at(-1)).toEqual([12345]);
  expect(storage.put.mock.calls.slice(-2)).toEqual([
    ["clock-alarm-activation", null],
    ["clock-alarm-at", { at: 12345, label: "planned" }],
  ]);
});
it("takes another place's message only for the place it owns", async () => {
  const { owner } = await alarmFixture();
  const elsewhere = { ...scope, spaceId: decodeOpaqueId("elsewhere", "SpaceId") };
  const message = { eventId: "event-1", toPlaceId: "elsewhere", kind: "weather" };
  await expect(owner.answerPlace(elsewhere, message as never)).rejects.toThrow(
    RuntimeRouteKeyMismatchError,
  );
  expect(clock.claim).not.toHaveBeenCalled();
});

it("starts no next attempt at the 250 ms activation cutoff", async () => {
  const { owner } = await alarmFixture();
  vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(250);
  await owner.alarm();
  expect(clock.advance.mock.calls.map((call) => call[2]?.admit)).toEqual([true]);
});
it("removes the alarm without attempts when the durable plan is paused or exhausted", async () => {
  const { owner, storage } = await alarmFixture();
  clock.plan.mockResolvedValue({ policyVersion: 8n, nextAlarmAt: null });
  await owner.alarm();
  expect(clock.advance.mock.calls).toEqual([]);
  expect(storage.deleteAlarm.mock.calls).toEqual([[]]);
  expect(storage.setAlarm.mock.calls).toHaveLength(1);
});
it("sets no next alarm for a private world nobody is in, and one again when someone comes", async () => {
  const { owner, storage } = await alarmFixture();
  clock.unattended.mockResolvedValueOnce(true);
  await owner.alarm();
  expect(clock.advance).not.toHaveBeenCalled();
  expect(storage.deleteAlarm).toHaveBeenCalledOnce();
  storage.setAlarm.mockClear();
  await owner.attend(scope);
  expect(storage.setAlarm).toHaveBeenCalledOnce();
  // Attended just now, it works on without asking again.
  clock.unattended.mockClear();
  await owner.alarm();
  expect(clock.unattended).not.toHaveBeenCalled();
  expect(clock.advance).toHaveBeenCalled();
});

it("says a look may show a rested world's old state until its due time is lived through", async () => {
  const { owner, storage } = await alarmFixture();
  const rested = async () => {
    const reply = await owner.lookAround(scope, context);
    if (!reply.ok) throw new Error(JSON.stringify(reply.failure));
    return reply.value.rested;
  };
  clock.unattended.mockResolvedValue(false);
  clock.snapshotAttendance.mockReturnValue(false);
  expect(await rested()).toBe(true);
  // Too much is due for one call: the visitor is told to ask again, and the alarm works on.
  clock.catchUp.mockRejectedValueOnce(new WorldCatchingUpError());
  expect(await owner.liveThrough(scope, context)).toEqual({
    ok: false,
    failure: { code: "world_catching_up" },
  });
  expect(storage.setAlarm).toHaveBeenCalled();
  expect(await rested()).toBe(true);
  await owner.liveThrough(scope, context);
  expect(await rested()).toBe(false);
  expect(await owner.mayRest(scope)).toMatchObject({ rested: false });
  // It rests again once nobody has been in it for an hour, however soon after.
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
  clock.unattended.mockResolvedValue(true);
  clock.snapshotAttendance.mockReturnValue(true);
  await owner.alarm();
  expect(await rested()).toBe(true);
  // A town never rests: once known for one, its looks ask nothing more.
  clock.unattended.mockResolvedValue(null);
  clock.snapshotAttendance.mockReturnValue(null);
  expect(await rested()).toBe(false);
  clock.unattended.mockClear();
  expect(await rested()).toBe(false);
  expect(clock.unattended).not.toHaveBeenCalled();
});

it("answers a read after a restart only once what an act left is lived through", async () => {
  // A new owner: only the record says an act's time is still to be lived through.
  const { owner } = await alarmFixture();
  clock.unattended.mockResolvedValue(false);
  // Nothing is due any more, but the rules of the last deadline may not have run: no plan shows it.
  clock.plan.mockResolvedValue({ policyVersion: 7n, nextAlarmAt: null, played: true });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  // An attempt that fails leaves it to the next read.
  clock.live.mockRejectedValueOnce(new WorldCatchingUpError());
  expect(await owner.liveThrough(scope, context)).toMatchObject({ ok: false });
  expect(await owner.mayRest(scope)).toMatchObject({ rested: true });
  const living = Promise.withResolvers<Awaited<ReturnType<typeof clock.live>>>();
  clock.live.mockReturnValueOnce(living.promise);
  let answered = false;
  const read = owner.liveThrough(scope, context).then((reply) => {
    answered = true;
    return reply;
  });
  await vi.waitFor(() => expect(clock.live).toHaveBeenCalledTimes(2));
  expect(answered).toBe(false);
  living.resolve({ owner: {}, lived: true } as Awaited<typeof living.promise>);
  expect(await read).toMatchObject({ ok: true });
  expect(await owner.mayRest(scope)).toMatchObject({ rested: false });
});

function visitorAct(type: string, commandId: string, payload: object): WorldCommandInput {
  const { spaceId: _here, ...world } = scope;
  const target = { ...world, kind: "world", id: scope.worldId } as const;
  return {
    scope,
    epochs: { routingEpoch: 1n, authorityEpoch: 1n },
    command: decodeCommandEnvelope(
      {
        schemaVersion: 1,
        commandId,
        type,
        target: { version: 1, ...target },
        expected: {},
        issuedAt: "2026-10-01T00:00:00.000Z",
        context: { version: 1, correlationId: "together", requestId: commandId },
        attribution: { effectiveActorId: "alarm-test", causalRootActionId: "together" },
        payload,
      },
      target,
      (value) => value,
    ),
  };
}

it("starts a visitor's act only once the time of the one before it is lived through", async () => {
  const { owner } = await alarmFixture();
  clock.plan.mockResolvedValue({ policyVersion: 7n, nextAlarmAt: null, played: true });
  const lived = { owner: {}, lived: true } as Awaited<ReturnType<typeof clock.live>>;
  const order: string[] = [];
  const written = Promise.withResolvers<void>();
  const living = Promise.withResolvers<void>();
  clock.submit.mockImplementation(async (input, _context, _time, _generation, place) => {
    order.push(input.command.commandId);
    place?.stepped?.();
    await written.promise;
    return {
      commandId: input.command.commandId,
      outcome: "committed",
      events: [],
      value: {},
    } as never;
  });
  // A new owner first lives through what the record may still hold.
  clock.live.mockImplementationOnce(async () => {
    order.push("recovered");
    return lived;
  });
  clock.live.mockImplementationOnce(async () => {
    order.push("living");
    await living.promise;
    order.push("lived");
    return lived;
  });
  clock.live.mockResolvedValue(lived);
  const say = (commandId: string) =>
    visitorAct("visitor.say", commandId, { schemaVersion: 1, text: "Hello." });
  const acts = [say("first"), say("second")].map((input) =>
    owner.submitWorldCommand(input, context),
  );
  await vi.waitFor(() => expect(order).toEqual(["recovered", "first"]));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(order).toEqual(["recovered", "first"]);
  written.resolve();
  await vi.waitFor(() => expect(order).toContain("living"));
  living.resolve();
  expect(await Promise.all(acts)).toMatchObject([{ ok: true }, { ok: true }]);
  expect(order).toEqual(["recovered", "first", "living", "lived", "second"]);
});

it.each(["committed", "refused"] as const)(
  "slows a place whose %s acts leave no memory of it and wait over two seconds",
  async (outcome) => {
    const { owner } = await alarmFixture();
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    // Nothing is overdue: only the acts that wait show that the place is behind.
    const facts = {
      policy: {
        ...createTimelineClockPolicy(
          {
            epoch: 0n,
            wallEpoch: "1970-01-01T00:00:00.000Z",
            simulationMillisecondsPerWallMillisecond: 1,
            decisionIntervalMs: 100n,
          },
          0n,
          0n,
        ),
        running: true,
      },
      nextDueAt: null,
      simulationTime: 0n,
    } as unknown as ClockOwnerState;
    const committed = (commandId: string) =>
      ({ commandId, outcome: "committed", events: [], value: {} }) as never;
    clock.plan.mockImplementation(async (_scope, _time, _generation, _place, read) => {
      if (outcome === "committed") read?.(facts);
      return { policyVersion: 7n, nextAlarmAt: 12345 };
    });
    if (outcome === "refused") clock.reader.clockOwner.mockResolvedValue(facts);
    const queued = Promise.withResolvers<void>();
    clock.submit.mockImplementation(async (input) => {
      await queued.promise;
      now += 3_000;
      if (outcome === "refused") throw new AuthorizationRefusedError("not theirs");
      return committed(input.command.commandId);
    });
    clock.pace.mockResolvedValue(committed("slowed"));
    // Writing on a thing runs alone, so the journal holds no clock after it.
    // Independent players can all enter the mailbox while the first write is blocked.
    const acts = ["first", "second", "third"].map((id) =>
      owner.submitWorldCommand(
        visitorAct("visitor.write", id, { schemaVersion: 1 }),
        constructTrustedExecutionContext({ ...context, personaId: id }),
      ),
    );
    await vi.waitFor(() => expect(owner["mailbox"].state().depth).toBe(3));
    queued.resolve();
    const replies = await Promise.all(acts);
    expect(replies.map(({ ok }) => ok)).toEqual(Array(3).fill(outcome === "committed"));
    expect(clock.pace.mock.calls.map(([, , change]) => change)).toEqual([
      { speedPercent: 50, placeTime: 6_000n, behindMs: 6_000 },
    ]);
  },
);

it("retains recovery alarm and activation identity when processing fails", async () => {
  const { owner, storage } = await alarmFixture();
  const failure = new Error("database unavailable");
  clock.advance.mockRejectedValueOnce(failure);
  await expect(owner.alarm()).rejects.toBe(failure);
  expect(storage.setAlarm.mock.calls).toHaveLength(1);
  expect(storage.deleteAlarm.mock.calls).toEqual([]);
  expect(storage.put.mock.calls.map((call) => call[0])).toEqual([
    "clock-alarm-scope",
    "clock-alarm-at",
    "clock-alarm-activation",
  ]);
});
it("reuses an interrupted activation id instead of admitting that horizon twice", async () => {
  const { owner } = await alarmFixture({
    id: "interrupted-activation",
    policyVersion: 7n,
    ownerGeneration: 1n,
  });
  await owner.alarm();
  expect(clock.advance.mock.calls.map((call) => call[2])).toEqual([
    { activationId: "interrupted-activation", policyVersion: 7n, ownerGeneration: 1n, admit: true },
    {
      activationId: "interrupted-activation",
      policyVersion: 7n,
      ownerGeneration: 1n,
      admit: false,
    },
    {
      activationId: "interrupted-activation",
      policyVersion: 7n,
      ownerGeneration: 1n,
      admit: false,
    },
    {
      activationId: "interrupted-activation",
      policyVersion: 7n,
      ownerGeneration: 1n,
      admit: false,
    },
  ]);
  expect(crypto.randomUUID).toHaveBeenCalledTimes(1);
});
it("supersedes the interrupted activation when its policy version changes", async () => {
  const { owner } = await alarmFixture({
    id: "obsolete-activation",
    policyVersion: 6n,
    ownerGeneration: 1n,
  });
  await owner.alarm();
  expect(clock.advance.mock.calls.map((call) => call[2]?.policyVersion)).toEqual([7n, 7n, 7n, 7n]);
  expect(clock.advance.mock.calls.map((call) => call[2]?.activationId)).toEqual([
    "123e4567-e89b-42d3-a456-426614174000",
    "123e4567-e89b-42d3-a456-426614174000",
    "123e4567-e89b-42d3-a456-426614174000",
    "123e4567-e89b-42d3-a456-426614174000",
  ]);
});
it("serializes duplicate delivery so older cleanup cannot overwrite the next activation", async () => {
  const { owner, storage } = await alarmFixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  clock.advance.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
    return { status: "advanced", commands: [] };
  });
  const first = owner.alarm();
  const second = owner.alarm();
  await entered.promise;
  expect(clock.plan.mock.calls).toHaveLength(1);
  expect(storage.setAlarm.mock.calls).toHaveLength(1);
  release.resolve();
  await Promise.all([first, second]);
  expect(clock.advance.mock.calls.map((call) => call[2]?.admit)).toEqual([
    true,
    false,
    false,
    false,
    true,
    false,
    false,
    false,
  ]);
  expect(storage.setAlarm.mock.calls.filter((call) => call[0] === 12345)).toEqual([
    [12345],
    [12345],
  ]);
});
it.each(["PauseWorld", "ResumeWorld", "SetClockPolicy"] as const)(
  "finishes delayed old cleanup before %s supersedes its alarm intent",
  async (type) => {
    const { owner, storage } = await alarmFixture();
    const payload =
      type === "SetClockPolicy"
        ? {
            schemaVersion: 1,
            simulationMillisecondsPerWallMillisecond: 1,
            catchUpCapMs: 1n,
          }
        : { schemaVersion: 1 };
    const target = {
      tenantId: scope.tenantId,
      worldId: scope.worldId,
      timelineId: scope.timelineId,
      kind: "world",
      id: scope.worldId,
    } as const;
    const input: WorldCommandInput = {
      scope,
      epochs: { routingEpoch: 1n, authorityEpoch: 1n },
      clockCommand: decodeClockCommand(type, payload),
      command: decodeCommandEnvelope(
        {
          schemaVersion: 1,
          commandId: `alarm-${type}`,
          type,
          target: { version: 1, ...target },
          expected: {},
          issuedAt: "2026-10-01T00:00:00.000Z",
          context: {
            version: 1,
            correlationId: "alarm-control-correlation",
            requestId: "alarm-control-request",
          },
          attribution: {
            effectiveActorId: "alarm-test",
            causalRootActionId: "alarm-control-action",
          },
          payload,
        },
        target,
        (value) => value,
      ),
    };
    const order: string[] = [];
    const cleanupEntered = Promise.withResolvers<void>();
    const finishCleanup = Promise.withResolvers<void>();
    clock.plan
      .mockImplementationOnce(async () => {
        order.push("plan:7");
        return { policyVersion: 7n, nextAlarmAt: 12345 };
      })
      .mockImplementationOnce(async () => {
        order.push("old-cleanup:started");
        cleanupEntered.resolve();
        await finishCleanup.promise;
        order.push("old-cleanup:finished");
        return { policyVersion: 7n, nextAlarmAt: 12345 };
      })
      .mockImplementationOnce(async () => {
        order.push("plan:8");
        return { policyVersion: 8n, nextAlarmAt: type === "PauseWorld" ? null : 23456 };
      });
    clock.advance.mockImplementationOnce(async (_scope, _time, activation) => {
      order.push(`advance:${activation?.policyVersion}`);
      return { status: "idle", commands: [] };
    });
    clock.submit.mockImplementationOnce(async (submitted) => {
      order.push(`submit:${submitted.command.type}`);
      return {
        commandId: submitted.command.commandId,
        outcome: "committed",
        events: [],
        value: {
          status: "committed",
          revision: "0",
          simulationTime: "0",
          complete: true,
          eventCount: 0,
          stateHash: "unchanged-by-control",
        },
      };
    });
    const obsoleteAlarm = owner.alarm();
    await cleanupEntered.promise;
    const control = owner.submitWorldCommand(input, context);
    await Promise.resolve();
    expect(clock.submit.mock.calls).toEqual([]);
    expect(order).toEqual(["plan:7", "advance:7", "old-cleanup:started"]);
    finishCleanup.resolve();
    await Promise.all([obsoleteAlarm, control]);
    expect(order).toEqual([
      "plan:7",
      "advance:7",
      "old-cleanup:started",
      "old-cleanup:finished",
      `submit:${type}`,
      "plan:8",
    ]);
    expect(clock.advance.mock.calls.map((call) => call[2]?.policyVersion)).toEqual([7n]);
    expect(clock.submit.mock.calls.map((call) => call[3])).toEqual([1n]);
    expect(clock.submit.mock.calls.map((call) => call[0].clockCommand)).toEqual([
      decodeClockCommand(type, payload),
    ]);
    if (type === "PauseWorld") {
      expect(storage.deleteAlarm.mock.calls).toEqual([[]]);
      expect(storage.deleteAlarm.mock.invocationCallOrder[0]).toBeGreaterThan(
        storage.setAlarm.mock.invocationCallOrder.at(-1) ?? 0,
      );
    } else {
      expect(storage.deleteAlarm.mock.calls).toEqual([]);
      expect(storage.setAlarm.mock.calls.at(-1)).toEqual([23456]);
    }
  },
);
it("stops after a refused command instead of repeating the rejected target in the activation", async () => {
  const { owner } = await alarmFixture();
  clock.advance.mockResolvedValueOnce({ status: "refused", commands: [] });
  await owner.alarm();
  expect(clock.advance.mock.calls.map((call) => call[2])).toEqual([
    {
      activationId: "123e4567-e89b-42d3-a456-426614174000",
      policyVersion: 7n,
      ownerGeneration: 1n,
      admit: true,
    },
  ]);
});
it("starts only its first attempt when mailbox waiting spent the activation cutoff", async () => {
  const { owner, storage } = await alarmFixture();
  const planningEntered = Promise.withResolvers<void>();
  const releasePlanning = Promise.withResolvers<void>();
  clock.plan.mockImplementationOnce(async () => {
    planningEntered.resolve();
    await releasePlanning.promise;
    return { policyVersion: 7n, nextAlarmAt: 12345 };
  });
  const waitingControl = owner.reconcileAlarm(scope);
  await planningEntered.promise;
  vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(250);
  const queuedAlarm = owner.alarm();
  releasePlanning.resolve();
  await Promise.all([waitingControl, queuedAlarm]);
  // However long it waited, an activation moves the place on (issue 1968): its first attempt starts.
  expect(clock.advance.mock.calls.map((call) => call[2]?.admit)).toEqual([true]);
  expect(storage.setAlarm.mock.calls.at(-1)).toEqual([12345]);
});
it("measures an alarm queued behind a running entry against its own mark", async () => {
  const { storage, state } = await alarmFixture();
  const recorded = new InMemoryRuntimeMetrics();
  const owner = new (class extends SpaceDO {
    protected override get metrics() {
      return recorded;
    }
  })(state, environment);
  let mark: unknown;
  storage.get.mockImplementation(async (key) =>
    key === "clock-alarm-at"
      ? mark
      : key === "clock-alarm-generation"
        ? 1n
        : key === "clock-alarm-scope"
          ? scope
          : undefined,
  );
  storage.put.mockImplementation(async (key, value) => {
    if (key === "clock-alarm-at") mark = value;
  });
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  const planningEntered = Promise.withResolvers<void>();
  const releasePlanning = Promise.withResolvers<void>();
  clock.plan.mockImplementationOnce(async () => {
    planningEntered.resolve();
    await releasePlanning.promise;
    return { policyVersion: 7n, nextAlarmAt: 61_000 };
  });
  // The control outlasts its 1 s recovery alarm, which is delivered on time, then sets the next.
  const control = owner.reconcileAlarm(scope);
  await planningEntered.promise;
  now.mockReturnValue(1_000);
  const delivered = owner.alarm();
  releasePlanning.resolve();
  await Promise.all([control, delivered]);
  expect(
    recorded.points.flatMap((point) =>
      point.name === "alarm_lateness_ms" ? [[point.label, point.value]] : [],
    ),
  ).toEqual([["recovery", 0]]);
});
it("keeps a recovery wake while a later act of the place is in flight, and plans once the last settles", async () => {
  // Issue 1968: on a paused place an act's write commits while a ResumeWorld that has set its
  // recovery alarm is not yet in the memory the act's plan reads. That plan finds nothing to wake.
  const { owner, storage } = await alarmFixture();
  vi.spyOn(Date, "now").mockReturnValue(0);
  const target = {
    tenantId: scope.tenantId,
    worldId: scope.worldId,
    timelineId: scope.timelineId,
    kind: "world",
    id: scope.worldId,
  } as const;
  const control = (type: "PauseWorld" | "ResumeWorld"): WorldCommandInput => ({
    scope,
    epochs: { routingEpoch: 1n, authorityEpoch: 1n },
    clockCommand: decodeClockCommand(type, { schemaVersion: 1 }),
    command: decodeCommandEnvelope(
      {
        schemaVersion: 1,
        commandId: `in-flight-${type}`,
        type,
        target: { version: 1, ...target },
        expected: {},
        issuedAt: "2026-10-01T00:00:00.000Z",
        context: { version: 1, correlationId: "in-flight", requestId: `in-flight-${type}` },
        attribution: { effectiveActorId: "alarm-test", causalRootActionId: "in-flight" },
        payload: { schemaVersion: 1 },
      },
      target,
      (value) => value,
    ),
  });
  const earlierWritten = Promise.withResolvers<void>();
  const laterSubmitted = Promise.withResolvers<void>();
  const laterWritten = Promise.withResolvers<void>();
  const committed = (input: WorldCommandInput) => ({
    commandId: input.command.commandId,
    outcome: "committed" as const,
    events: [],
    value: {
      status: "committed" as const,
      revision: "0",
      simulationTime: "0",
      complete: true,
      eventCount: 0,
      stateHash: "unchanged-by-control",
    },
  });
  clock.submit
    .mockImplementationOnce(async (input, _context, _time, _generation, place) => {
      place?.stepped?.();
      await earlierWritten.promise;
      return committed(input);
    })
    .mockImplementationOnce(async (input) => {
      laterSubmitted.resolve();
      await laterWritten.promise;
      return committed(input);
    });
  clock.plan
    .mockResolvedValueOnce({ policyVersion: 7n, nextAlarmAt: null })
    .mockResolvedValueOnce({ policyVersion: 8n, nextAlarmAt: 23456 });
  const earlier = owner.submitWorldCommand(control("PauseWorld"), context);
  const later = owner.submitWorldCommand(control("ResumeWorld"), context);
  await laterSubmitted.promise;
  earlierWritten.resolve();
  await earlier;
  // One recovery wake covers both acts: neither the later act nor the earlier one's reconciliation
  // writes it again, or removes it.
  expect(storage.deleteAlarm).not.toHaveBeenCalled();
  expect(storage.setAlarm.mock.calls).toEqual([[1_000]]);
  laterWritten.resolve();
  await later;
  expect(storage.setAlarm.mock.calls.at(-1)).toEqual([23456]);
});
it.each(["activation", "cleanup"] as const)(
  "fences delayed old %s; the superseded instance stays fenced and never overwrites the newer alarm",
  async (phase) => {
    const { owner, storage, state } = await alarmFixture();
    let currentGeneration = 1n;
    storage.get.mockImplementation(async (key) =>
      key === "clock-alarm-generation"
        ? currentGeneration
        : key === "clock-alarm-scope"
          ? scope
          : undefined,
    );
    storage.put.mockImplementation(async (key, value) => {
      if (key === "clock-alarm-generation" && typeof value === "bigint") currentGeneration = value;
    });
    clock.claim.mockResolvedValueOnce(1n).mockResolvedValueOnce(2n);
    // PostgreSQL holds the latest claim: 1 once this owner claimed, 2 once the replacement did.
    clock.observe.mockImplementation(async () => BigInt(clock.claim.mock.calls.length));
    const cleanupEntered = Promise.withResolvers<void>();
    const finishCleanup = Promise.withResolvers<void>();
    if (phase === "cleanup")
      clock.plan.mockResolvedValueOnce({ policyVersion: 7n, nextAlarmAt: 12345 });
    clock.plan
      .mockImplementationOnce(async () => {
        cleanupEntered.resolve();
        await finishCleanup.promise;
        return { policyVersion: 7n, nextAlarmAt: 12345 };
      })
      .mockResolvedValueOnce({ policyVersion: 7n, nextAlarmAt: 23456 });
    clock.advance.mockResolvedValueOnce({ status: "idle", commands: [] });
    const obsoleteAlarm = owner.alarm();
    await cleanupEntered.promise;
    vi.mocked(crypto.randomUUID).mockReturnValueOnce("123e4567-e89b-42d3-a456-426614174001");
    const replacement = new SpaceDO(state, environment);
    await replacement.reconcileAlarm(scope);
    finishCleanup.resolve();
    await expect(obsoleteAlarm).rejects.toEqual(
      new JournalRevisionConflictError("owner-generation", 1n, 2n),
    );
    expect(currentGeneration).toBe(2n);
    // Each claims with the seat it holds: the first, which no replacement has given away.
    const held = { route: await runtimeRouteName("space", scope), seat: null };
    expect(clock.claim.mock.calls).toEqual([
      [
        scope,
        "cloudflare:123e4567-e89b-42d3-a456-426614174000",
        { retry: false, load: true, acquired: expect.any(Function) },
        held,
      ],
      [
        scope,
        "cloudflare:123e4567-e89b-42d3-a456-426614174001",
        { retry: false, load: false, acquired: expect.any(Function) },
        held,
      ],
    ]);
    expect(clock.plan.mock.calls.map((call) => call[2])).toEqual(
      phase === "activation" ? [1n, 2n] : [1n, 1n, 2n],
    );
    expect(clock.advance.mock.calls.map((call) => call[2]?.ownerGeneration)).toEqual(
      phase === "activation" ? [] : [1n],
    );
    expect(storage.put.mock.calls.filter((call) => call[0] === "clock-alarm-activation")).toEqual(
      phase === "activation"
        ? []
        : [
            [
              "clock-alarm-activation",
              {
                id: "123e4567-e89b-42d3-a456-426614174000",
                policyVersion: 7n,
                ownerGeneration: 1n,
              },
            ],
            ["clock-alarm-activation", null],
          ],
    );
    expect(storage.setAlarm.mock.calls.at(-1)).toEqual([23456]);
    expect(storage.deleteAlarm.mock.calls).toEqual([]);
    // The replacement supersedes this owner: it never re-claims or touches the newer alarm.
    await expect(owner.reconcileAlarm(scope)).rejects.toEqual(
      new JournalRevisionConflictError("owner-generation", 1n, 2n),
    );
    expect(clock.claim.mock.calls).toHaveLength(2);
    expect(currentGeneration).toBe(2n);
    expect(storage.setAlarm.mock.calls.at(-1)).toEqual([23456]);
    // After the refusal settles, the superseded incarnation resets so a fresh one can claim.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.abort).toHaveBeenCalledWith("clock owner superseded by a newer generation");
  },
);
it("fences the native trusted continuation RPC with the cached owner generation", async () => {
  const { owner } = await alarmFixture();
  clock.resume.mockResolvedValueOnce(undefined);
  await owner.resumeWorldCommand(scope, context);
  await owner.resumeWorldCommand(scope, context);
  const held = { route: await runtimeRouteName("space", scope), seat: null };
  expect(clock.claim.mock.calls).toEqual([
    [
      scope,
      "cloudflare:123e4567-e89b-42d3-a456-426614174000",
      { retry: false, load: false, acquired: expect.any(Function) },
      held,
    ],
  ]);
  expect(clock.resume.mock.calls).toEqual([
    [scope, context, 1n],
    [scope, context, 1n],
  ]);
  expect(clock.plan.mock.calls.map((call) => call[2])).toEqual([1n, 1n]);
});
it("gives a place's held model answers to its new owner before that owner can take a step", async () => {
  const next = await alarmFixture();
  const seat = "123e4567-e89b-42d3-a456-426614174009";
  const answers = () =>
    next.storage.put.mock.calls.filter(([key]) => key.startsWith("late-choice:"));
  const held = [["late-choice:baker", { choice: "rest", takenBy: "step-1" }]] as const;
  const { state } = await alarmFixture();
  vi.spyOn(state.storage, "list").mockResolvedValue(
    new Map<string, unknown>([...held, ["late-choice:smith", null]]),
  );
  let reachable = false;
  const old = new SpaceDO(state, {
    ...environment,
    SPACE_DO: {
      ...namespace,
      get: () => {
        if (!reachable) throw new Error("unreachable");
        return next.owner;
      },
    },
  });
  let owned: string | null = null;
  vi.spyOn(PostgreSqlOwnerPlacements.prototype, "seat").mockImplementation(async () => owned);
  const published = vi
    .spyOn(PostgreSqlOwnerPlacements.prototype, "handOver")
    .mockImplementation(async () => {
      // From this commit on, the new owner may run the retry of the step that took the answer.
      expect(answers()).toEqual(held);
      owned = seat;
    });
  const operator = constructTrustedExecutionContext({
    ...context,
    grants: [decodeOpaqueId("runtime:world-operate", "GrantRef")],
  });
  const move = () => old.handOver(scope, operator, null, seat, { colo: null, roundTripMs: 1 });
  // Answers that can't be sent keep the place where it is.
  await expect(move()).rejects.toThrow("unreachable");
  expect(published).not.toHaveBeenCalled();
  reachable = true;
  // The rest of the hand-over may fail and come later: it brings no answer a second time.
  vi.spyOn(next.owner, "takeOver").mockRejectedValueOnce(new Error("unreachable"));
  expect(await move()).toBe("replaced");
  expect(published).toHaveBeenCalledOnce();
  await old.alarm().catch(() => undefined);
  expect(next.owner.takeOver).toHaveBeenCalledTimes(2);
  expect(answers()).toEqual(held);
});
