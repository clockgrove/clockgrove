import { ContractDecodeError } from "@clockgrove/contracts";
import { SPATIAL_MAX_TIME } from "@clockgrove/domain";
import { encodeCanonicalNode } from "./canonical-node.js";
import { decodeSharedTime, type SharedTime } from "./shared-time.js";
import { decodeSkip, type SkipChoice } from "./skip.js";
import type { GenesisClockPolicy } from "./world-birth.js";

export const CLOCK_POLICY_CHANGED = "ClockPolicyChanged";

/** Canonical timeline policy; physical simulation state advances independently. */
export interface TimelineClockPolicy {
  readonly schemaVersion: 1;
  readonly version: bigint;
  readonly running: boolean;
  readonly simulationAnchor: bigint;
  readonly wallAnchor: bigint;
  readonly simulationMillisecondsPerWallMillisecond: number;
  readonly catchUpCapMs: bigint;
  /** Longest wall pause a fork may impose on this timeline; absent means the default. */
  readonly forkPauseBoundMs?: number;
  /**
   * The world's time moves with play: only what a player does moves it, never the wall. Then
   * `simulationAnchor` is the time their last act took the world to. Absent, time runs on its own.
   */
  readonly time?: "play";
  readonly skip?: readonly SkipChoice[];
  readonly shared?: SharedTime;
  /** The wait that took the world there, until the player's next act that takes time. */
  readonly wait?: ClockWait;
}

/** A player's wait, and what cut it short. */
export interface ClockWait {
  readonly commandId: string;
  readonly roused?: {
    /** The event the pack marks as rousing, when it happened and what the player is told of it. */
    readonly eventId: string;
    readonly at: bigint;
    readonly text: string;
  };
}

/** Whether wall time moves this clock: not while it's paused, nor where time moves with play. */
export function clockRunsOnItsOwn(policy: Pick<TimelineClockPolicy, "running" | "time">): boolean {
  return policy.running && policy.time !== "play";
}

/** Decision (issue 527): live is never paused longer than 2,000 ms by a fork, so an author cannot stall it. */
export const DEFAULT_FORK_PAUSE_BOUND_MS = 2_000;

/** The smallest declared fork pause bound among the policies, else the default. */
export function forkPauseBoundMs(policies: readonly TimelineClockPolicy[]): number {
  let bound = DEFAULT_FORK_PAUSE_BOUND_MS;
  for (const policy of policies) {
    if (policy.forkPauseBoundMs !== undefined && policy.forkPauseBoundMs < bound) {
      bound = policy.forkPauseBoundMs;
    }
  }
  return bound;
}

export type ClockCommand =
  | Readonly<{ type: "PauseWorld" | "ResumeWorld"; schemaVersion: 1 }>
  | Readonly<{
      type: "SetClockPolicy";
      schemaVersion: 1;
      simulationMillisecondsPerWallMillisecond: number;
      catchUpCapMs: bigint;
      /** Declares the policy's fork pause bound; absent keeps the bound the policy holds. */
      forkPauseBoundMs?: number;
    }>;

export function isClockCommand(type: string): boolean {
  return type === "PauseWorld" || type === "ResumeWorld" || type === "SetClockPolicy";
}

/** Decode the control payload after the transport's canonical-node decoding. */
export function decodeClockCommand(
  type: "SetClockPolicy",
  payload: unknown,
): Extract<ClockCommand, { type: "SetClockPolicy" }>;
export function decodeClockCommand(type: string, payload: unknown): ClockCommand;
export function decodeClockCommand(type: string, payload: unknown): ClockCommand {
  if (!isClockCommand(type)) throw new ContractDecodeError("type", "unknown clock command");
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new ContractDecodeError("payload", "expected a clock control object");
  }
  if (!("schemaVersion" in payload) || payload.schemaVersion !== 1) {
    throw new ContractDecodeError("payload.schemaVersion", "expected version 1");
  }
  const keys =
    type === "SetClockPolicy"
      ? [
          "schemaVersion",
          "simulationMillisecondsPerWallMillisecond",
          "catchUpCapMs",
          "forkPauseBoundMs",
        ]
      : ["schemaVersion"];
  if (Object.keys(payload).some((key) => !keys.includes(key))) {
    throw new ContractDecodeError("payload", "unknown clock control field");
  }
  if (type === "PauseWorld" || type === "ResumeWorld") return { type, schemaVersion: 1 };
  if (
    !("simulationMillisecondsPerWallMillisecond" in payload) ||
    typeof payload.simulationMillisecondsPerWallMillisecond !== "number" ||
    !Number.isInteger(payload.simulationMillisecondsPerWallMillisecond) ||
    payload.simulationMillisecondsPerWallMillisecond < 1 ||
    payload.simulationMillisecondsPerWallMillisecond > 1_000_000
  ) {
    throw new ContractDecodeError(
      "payload.simulationMillisecondsPerWallMillisecond",
      "expected integer from 1 through 1000000",
    );
  }
  if (
    !("catchUpCapMs" in payload) ||
    typeof payload.catchUpCapMs !== "bigint" ||
    payload.catchUpCapMs <= 0n ||
    payload.catchUpCapMs > SPATIAL_MAX_TIME
  ) {
    throw new ContractDecodeError(
      "payload.catchUpCapMs",
      "expected positive signed-64-bit simulation milliseconds",
    );
  }
  const forkPauseBound = "forkPauseBoundMs" in payload ? payload.forkPauseBoundMs : undefined;
  if ("forkPauseBoundMs" in payload && !isForkPauseBound(forkPauseBound)) {
    throw new ContractDecodeError(
      "payload.forkPauseBoundMs",
      `expected integer from 1 through ${DEFAULT_FORK_PAUSE_BOUND_MS}`,
    );
  }
  return {
    type: "SetClockPolicy",
    schemaVersion: 1,
    simulationMillisecondsPerWallMillisecond: payload.simulationMillisecondsPerWallMillisecond,
    catchUpCapMs: payload.catchUpCapMs,
    ...(isForkPauseBound(forkPauseBound) ? { forkPauseBoundMs: forkPauseBound } : {}),
  };
}

function isForkPauseBound(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= DEFAULT_FORK_PAUSE_BOUND_MS
  );
}

function decodeClockWait(value: unknown): ClockWait {
  const bad = () => new ContractDecodeError("clockPolicy.wait", "expected a wait");
  if (typeof value !== "object" || value === null) throw bad();
  const { commandId, roused, ...rest } = value as Record<string, unknown>;
  if (typeof commandId !== "string" || Object.keys(rest).length > 0) throw bad();
  if (roused === undefined) return { commandId };
  if (typeof roused !== "object" || roused === null) throw bad();
  const { eventId, at, text, ...others } = roused as Record<string, unknown>;
  if (
    typeof eventId !== "string" ||
    typeof at !== "bigint" ||
    typeof text !== "string" ||
    Object.keys(others).length > 0
  )
    throw bad();
  return { commandId, roused: { eventId, at, text } };
}

/** Stored policy decoding errors must be mapped to journal integrity failures by the store. */
export function decodeTimelineClockPolicy(value: unknown): TimelineClockPolicy {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ContractDecodeError("clockPolicy", "expected a timeline policy object");
  }
  const fields = [
    "schemaVersion",
    "version",
    "running",
    "simulationAnchor",
    "wallAnchor",
    "simulationMillisecondsPerWallMillisecond",
    "catchUpCapMs",
    "forkPauseBoundMs",
    "time",
    "wait",
    "shared",
    "skip",
  ];
  if (
    Object.keys(value).some((key) => !fields.includes(key)) ||
    ("time" in value && value.time !== "play") ||
    ("wait" in value && !("time" in value)) ||
    ("skip" in value && !("time" in value)) ||
    ("shared" in value && (!("time" in value) || "wait" in value)) ||
    !("version" in value) ||
    typeof value.version !== "bigint" ||
    value.version < 0n ||
    !("running" in value) ||
    typeof value.running !== "boolean" ||
    !("simulationAnchor" in value) ||
    typeof value.simulationAnchor !== "bigint" ||
    value.simulationAnchor < 0n ||
    !("wallAnchor" in value) ||
    typeof value.wallAnchor !== "bigint" ||
    value.wallAnchor < 0n
  ) {
    throw new ContractDecodeError("clockPolicy", "invalid timeline policy fields");
  }
  const forkPauseBound = "forkPauseBoundMs" in value ? value.forkPauseBoundMs : undefined;
  if ("forkPauseBoundMs" in value && !isForkPauseBound(forkPauseBound)) {
    throw new ContractDecodeError(
      "clockPolicy.forkPauseBoundMs",
      `expected integer from 1 through ${DEFAULT_FORK_PAUSE_BOUND_MS}`,
    );
  }
  const control = decodeClockCommand("SetClockPolicy", {
    schemaVersion: "schemaVersion" in value ? value.schemaVersion : undefined,
    simulationMillisecondsPerWallMillisecond:
      "simulationMillisecondsPerWallMillisecond" in value
        ? value.simulationMillisecondsPerWallMillisecond
        : undefined,
    catchUpCapMs: "catchUpCapMs" in value ? value.catchUpCapMs : undefined,
  });
  return {
    schemaVersion: 1,
    version: value.version,
    running: value.running,
    simulationAnchor: value.simulationAnchor,
    wallAnchor: value.wallAnchor,
    simulationMillisecondsPerWallMillisecond: control.simulationMillisecondsPerWallMillisecond,
    catchUpCapMs: control.catchUpCapMs,
    ...(typeof forkPauseBound === "number" ? { forkPauseBoundMs: forkPauseBound } : {}),
    ...("time" in value ? { time: "play" as const } : {}),
    ...("skip" in value ? { skip: decodeSkip(value.skip, value.simulationAnchor) } : {}),
    ...("shared" in value
      ? { shared: decodeSharedTime(value.shared, value.simulationAnchor) }
      : {}),
    ...("wait" in value ? { wait: decodeClockWait(value.wait) } : {}),
  };
}

/** Decode the installed genesis policy rather than reconstructing pack configuration. */
export function decodeGenesisClockPolicy(value: unknown): GenesisClockPolicy {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "epoch",
          "wallEpoch",
          "simulationMillisecondsPerWallMillisecond",
          "decisionIntervalMs",
          "time",
        ].includes(key),
    ) ||
    ("time" in value && value.time !== "own" && value.time !== "play" && value.time !== "either") ||
    !("epoch" in value) ||
    typeof value.epoch !== "bigint" ||
    value.epoch < 0n ||
    !("wallEpoch" in value) ||
    typeof value.wallEpoch !== "string" ||
    !Number.isFinite(Date.parse(value.wallEpoch)) ||
    !("decisionIntervalMs" in value) ||
    typeof value.decisionIntervalMs !== "bigint" ||
    value.decisionIntervalMs <= 0n
  ) {
    throw new ContractDecodeError("genesisClockPolicy", "invalid installed clock policy");
  }
  const control = decodeClockCommand("SetClockPolicy", {
    schemaVersion: 1,
    simulationMillisecondsPerWallMillisecond:
      "simulationMillisecondsPerWallMillisecond" in value
        ? value.simulationMillisecondsPerWallMillisecond
        : undefined,
    catchUpCapMs: 86_400_000n,
  });
  return {
    ...("time" in value ? { time: value.time as NonNullable<GenesisClockPolicy["time"]> } : {}),
    epoch: value.epoch,
    wallEpoch: value.wallEpoch,
    decisionIntervalMs: value.decisionIntervalMs,
    simulationMillisecondsPerWallMillisecond: control.simulationMillisecondsPerWallMillisecond,
  };
}

export function createTimelineClockPolicy(
  genesis: GenesisClockPolicy,
  simulationTime: bigint,
  wallTime: bigint,
): TimelineClockPolicy {
  return {
    schemaVersion: 1,
    version: 0n,
    // Where time moves with play there is nothing to resume: it waits for the first act.
    running: genesis.time === "play",
    simulationAnchor: simulationTime,
    wallAnchor: wallTime,
    simulationMillisecondsPerWallMillisecond: genesis.simulationMillisecondsPerWallMillisecond,
    catchUpCapMs: 86_400_000n,
    ...(genesis.time === "play" ? { time: "play" as const } : {}),
  };
}

/**
 * Where a player's act takes the clock of a world whose time moves with play: from the time it ran at
 * to `until`. The world then lives through that time as a town's does (`clockEarnedSimulationTime`).
 */
export function playedClockPolicy(
  { wait: _over, shared: _closed, ...policy }: TimelineClockPolicy,
  until: bigint,
  waitCommandId?: string,
): TimelineClockPolicy {
  return {
    ...policy,
    version: policy.version + 1n,
    simulationAnchor: until < SPATIAL_MAX_TIME ? until : SPATIAL_MAX_TIME,
    ...(waitCommandId === undefined ? {} : { wait: { commandId: waitCommandId } }),
  };
}

/** What a recorded change of a world's clock says. */
export function clockChange(
  reason: string,
  before: TimelineClockPolicy,
  after: TimelineClockPolicy,
) {
  return {
    reason,
    previousVersion: before.version.toString(),
    clockPolicy: encodeCanonicalNode(after),
  };
}

/** The clock a fork starts with: nobody plays in one, so where time moves with play it is paused. */
export function forkedClockPolicy(policy: TimelineClockPolicy): TimelineClockPolicy {
  if (policy.time === undefined) return policy;
  const { time: _time, wait: _wait, shared: _shared, skip: _skip, ...own } = policy;
  return { ...own, running: false };
}

/** The clock of a wait that something ended early: the world stops at `at`, the time it happened. */
export function rousedClockPolicy(
  policy: TimelineClockPolicy,
  wait: ClockWait,
  roused: NonNullable<ClockWait["roused"]>,
): TimelineClockPolicy {
  return {
    ...policy,
    version: policy.version + 1n,
    simulationAnchor: roused.at,
    wait: { ...wait, roused },
  };
}

/**
 * The earned target is uncapped so an activation budget never discards backlog. It stops at the
 * end of the simulation time range, which 1e6x speed reaches after about 292 years of wall time.
 * Where time moves with play it is where the last act took the world, whatever the wall says.
 */
export function clockEarnedSimulationTime(policy: TimelineClockPolicy, now: bigint): bigint {
  const elapsed =
    clockRunsOnItsOwn(policy) && now > policy.wallAnchor ? now - policy.wallAnchor : 0n;
  const earned =
    policy.simulationAnchor + elapsed * BigInt(policy.simulationMillisecondsPerWallMillisecond);
  return earned < SPATIAL_MAX_TIME ? earned : SPATIAL_MAX_TIME;
}

export function transitionTimelineClockPolicy(
  policy: TimelineClockPolicy,
  command: ClockCommand,
  simulationTime: bigint,
  wallTime: bigint,
): TimelineClockPolicy {
  // Where time moves with play, whatever stops the clock stops it here: what is left of an act's or a
  // wait's time is not lived through.
  const { shared: _closed, ...stopped } = policy;
  const earned =
    policy.time === "play" ? simulationTime : clockEarnedSimulationTime(policy, wallTime);
  return {
    ...stopped,
    version: policy.version + 1n,
    running:
      command.type === "ResumeWorld" || (command.type === "SetClockPolicy" && policy.running),
    simulationAnchor: simulationTime > earned ? simulationTime : earned,
    wallAnchor: wallTime > policy.wallAnchor ? wallTime : policy.wallAnchor,
    ...(command.type === "SetClockPolicy"
      ? {
          simulationMillisecondsPerWallMillisecond:
            command.simulationMillisecondsPerWallMillisecond,
          catchUpCapMs: command.catchUpCapMs,
          ...(command.forkPauseBoundMs === undefined
            ? {}
            : { forkPauseBoundMs: command.forkPauseBoundMs }),
        }
      : {}),
  };
}

/**
 * The activation's admitted high-water horizon. A paused policy admits nothing new.
 * Callers persist this accounting independently of physical simulation state and revision.
 */
export function clockTarget(
  policy: TimelineClockPolicy,
  admittedHorizon: bigint,
  now: bigint,
): bigint {
  if (!policy.running) return admittedHorizon;
  const earned = clockEarnedSimulationTime(policy, now);
  if (earned <= admittedHorizon) return admittedHorizon;
  const capped = admittedHorizon + policy.catchUpCapMs;
  return earned < capped ? earned : capped;
}
