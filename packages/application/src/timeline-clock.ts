import { ContractDecodeError, decodeOpaqueId } from "@clockgrove/contracts";
import { SPATIAL_MAX_TIME } from "@clockgrove/domain";
import { encodeCanonicalNode } from "./canonical-node.js";
import { cutWait, decodeReports, type PlayReport } from "./play-report.js";
import { decodeSharedTime, type SharedTime } from "./shared-time.js";
import { decodeSkip, type SkipChoice } from "./skip.js";
import type { GenesisClockPolicy } from "./world-birth.js";

/** The journal event that records each change of a timeline's clock. */
export const CLOCK_POLICY_CHANGED = "ClockPolicyChanged";

/** Why a place's clock changed when an undo took the world back. */
export const UNDO = "Undo";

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
  /** The slowest the owner lets the place's own time run, in percent; absent means the default. */
  readonly slowestSpeedPercent?: number;
  /** How the place's own time runs while it differs from the world's clock (issue 1971). */
  readonly pace?: PlacePace;
  /** Every spell the place's own time ran slower than the world's clock; absent before the first. */
  readonly slowed?: SlowedSpells;
  /**
   * The world's time moves with play: only what a player does moves it, never the wall. Then
   * `simulationAnchor` is the time their last act took the world to. Absent, time runs on its own.
   */
  readonly time?: "play";
  readonly reports?: readonly PlayReport[];
  readonly skip?: readonly SkipChoice[];
  readonly shared?: SharedTime;
  /** The wait that took the world there, until the player's next act that takes time. */
  readonly wait?: ClockWait;
  /** Private provenance of the visitor whose agreement released pending requests. */
  readonly agreement?: ReturnType<typeof decodeAgreement>;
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

/**
 * A place's own time, in `speedPercent` of the world's clock, from its own anchors. It never passes
 * the world's clock, whose anchors stay as they were, so what the place lost is what it may make up.
 */
export interface PlacePace {
  readonly speedPercent: number;
  readonly simulationAnchor: bigint;
  readonly wallAnchor: bigint;
}

/** How often and how long a place's time ran slow: counted in the policy, so no history is read. */
export interface SlowedSpells {
  readonly times: bigint;
  /** Wall milliseconds of the finished spells. */
  readonly wallMs: bigint;
  /** When the last spell began, in wall milliseconds. */
  readonly since: bigint;
}

/** Decision (issue 1971): time may slow to a tenth unless the owner says otherwise. */
export const DEFAULT_SLOWEST_SPEED_PERCENT = 10;

/**
 * Decision (issue 1971): a place making up lost time runs a quarter faster than the world's clock, so
 * catching up asks little more of a place that has only just recovered. An hour lost at half speed
 * takes two hours to make up.
 */
export const CATCH_UP_SPEED_PERCENT = 125;

export const slowestSpeedPercent = (policy: TimelineClockPolicy): number =>
  policy.slowestSpeedPercent ?? DEFAULT_SLOWEST_SPEED_PERCENT;

/** The place's own speed in percent of the world's clock: 100 unless it is slowed or catching up. */
export const placeSpeedPercent = (policy: TimelineClockPolicy): number =>
  policy.pace?.speedPercent ?? 100;

const runsSlow = (policy: TimelineClockPolicy) => policy.running && placeSpeedPercent(policy) < 100;

/** How often and how long, up to `now`, the place's time ran slower than the world's clock. */
export function slowedSpells(policy: TimelineClockPolicy, now: bigint) {
  const { times, wallMs, since } = policy.slowed ?? { times: 0n, wallMs: 0n, since: 0n };
  const slow = runsSlow(policy);
  return {
    times,
    wallMs: wallMs + (slow && now > since ? now - since : 0n),
    since: slow ? since : null,
  };
}

/** What someone in the place is told of its speed; undefined at the world's own. */
export function placeSpeedWords(speedPercent: number): string | undefined {
  if (speedPercent < 100)
    return `So much is happening here that time runs slowly for everyone, at about ${speedPercent}% of its usual speed.`;
  if (speedPercent > 100)
    return "Time here is running a little fast, to make up what was lost while it was slow.";
  return undefined;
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
      /** The slowest the place's own time may run; absent keeps what the policy holds. */
      slowestSpeedPercent?: number;
    }>
  | Readonly<{
      type: typeof SET_PLACE_SPEED;
      schemaVersion: 1;
      speedPercent: number;
      /** The simulation time the place has reached, where its own time goes on from. */
      placeTime: bigint;
    }>;

/** The place's owner sets its speed under the system principal; no transport accepts this command. */
export const SET_PLACE_SPEED = "SetPlaceSpeed";

export function isClockCommand(type: string): boolean {
  return (
    type === "PauseWorld" ||
    type === "ResumeWorld" ||
    type === "SetClockPolicy" ||
    type === SET_PLACE_SPEED
  );
}

/** Whether a clock change's reason is a control of the whole world's clock, not of one place's time. */
export const isWorldClockControl = (reason: unknown): boolean =>
  typeof reason === "string" && isClockCommand(reason) && reason !== SET_PLACE_SPEED;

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
          "slowestSpeedPercent",
        ]
      : type === SET_PLACE_SPEED
        ? ["schemaVersion", "speedPercent", "placeTime"]
        : ["schemaVersion"];
  if (Object.keys(payload).some((key) => !keys.includes(key))) {
    throw new ContractDecodeError("payload", "unknown clock control field");
  }
  if (type === "PauseWorld" || type === "ResumeWorld") return { type, schemaVersion: 1 };
  if (type === SET_PLACE_SPEED) {
    const speedPercent = "speedPercent" in payload ? payload.speedPercent : undefined;
    if (!isSpeedPercent(speedPercent, CATCH_UP_SPEED_PERCENT))
      throw new ContractDecodeError(
        "payload.speedPercent",
        `expected integer from 1 through ${CATCH_UP_SPEED_PERCENT}`,
      );
    const placeTime = "placeTime" in payload ? payload.placeTime : undefined;
    if (typeof placeTime !== "bigint" || placeTime < 0n || placeTime > SPATIAL_MAX_TIME)
      throw new ContractDecodeError("payload.placeTime", "expected a simulation time");
    return { type, schemaVersion: 1, speedPercent, placeTime };
  }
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
  const slowest = "slowestSpeedPercent" in payload ? payload.slowestSpeedPercent : undefined;
  if ("slowestSpeedPercent" in payload && !isSpeedPercent(slowest))
    throw new ContractDecodeError(
      "payload.slowestSpeedPercent",
      "expected integer from 1 through 100",
    );
  return {
    type: "SetClockPolicy",
    schemaVersion: 1,
    simulationMillisecondsPerWallMillisecond: payload.simulationMillisecondsPerWallMillisecond,
    catchUpCapMs: payload.catchUpCapMs,
    ...(isForkPauseBound(forkPauseBound) ? { forkPauseBoundMs: forkPauseBound } : {}),
    ...(isSpeedPercent(slowest) ? { slowestSpeedPercent: slowest } : {}),
  };
}

function isSpeedPercent(value: unknown, most = 100): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= most;
}

/** The nonnegative bigint fields of a stored part of the policy, which has no others but `also`. */
function storedCounts<K extends string>(
  value: unknown,
  path: string,
  keys: readonly K[],
  also: readonly string[] = [],
): Record<K, bigint> {
  const fields = value as Record<string, unknown>;
  if (
    typeof value !== "object" ||
    value === null ||
    Object.keys(value).length !== keys.length + also.length ||
    keys.some((key) => typeof fields[key] !== "bigint" || (fields[key] as bigint) < 0n) ||
    also.some((key) => !(key in fields))
  )
    throw new ContractDecodeError(path, "invalid timeline policy fields");
  return Object.fromEntries(keys.map((key) => [key, fields[key]])) as Record<K, bigint>;
}

function storedPace(value: unknown): PlacePace {
  const path = "clockPolicy.pace";
  const anchors = storedCounts(value, path, ["simulationAnchor", "wallAnchor"], ["speedPercent"]);
  const { speedPercent } = value as { speedPercent: unknown };
  if (!isSpeedPercent(speedPercent, CATCH_UP_SPEED_PERCENT))
    throw new ContractDecodeError(path, "invalid speed");
  return { speedPercent, ...anchors };
}

function isForkPauseBound(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= DEFAULT_FORK_PAUSE_BOUND_MS
  );
}

function decodeAgreement(value: unknown) {
  if (!value || typeof value !== "object")
    throw new ContractDecodeError("clockPolicy.agreement", "expected an agreement");
  const { principalId, worldMembershipId, personaId, eventId, sequence, requests, ...extra } =
    value as Record<string, unknown>;
  if (
    Object.keys(extra).length ||
    typeof sequence !== "string" ||
    !/^[0-9]+$/u.test(sequence) ||
    !Array.isArray(requests)
  )
    throw new ContractDecodeError("clockPolicy.agreement", "invalid agreement");
  return {
    principalId: decodeOpaqueId(principalId, "PrincipalId"),
    worldMembershipId: decodeOpaqueId(worldMembershipId, "WorldMembershipId"),
    personaId: decodeOpaqueId(personaId, "WorldPersonaId"),
    eventId: decodeOpaqueId(eventId, "EventId"),
    sequence,
    requests: requests.map((id) => decodeOpaqueId(id, "CommandId")),
  };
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
    "slowestSpeedPercent",
    "pace",
    "slowed",
    "time",
    "wait",
    "agreement",
    "shared",
    "skip",
    "reports",
  ];
  if (
    Object.keys(value).some((key) => !fields.includes(key)) ||
    ("time" in value && value.time !== "play") ||
    ("agreement" in value && !("wait" in value)) ||
    ("wait" in value && !("time" in value)) ||
    ("reports" in value && !("time" in value)) ||
    ("skip" in value && !("time" in value)) ||
    ("shared" in value && "wait" in value) ||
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
    ...("slowestSpeedPercent" in value ? { slowestSpeedPercent: value.slowestSpeedPercent } : {}),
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
    ...(control.slowestSpeedPercent === undefined
      ? {}
      : { slowestSpeedPercent: control.slowestSpeedPercent }),
    ...("pace" in value ? { pace: storedPace(value.pace) } : {}),
    ...("slowed" in value
      ? {
          slowed: storedCounts(value.slowed, "clockPolicy.slowed", ["times", "wallMs", "since"]),
        }
      : {}),
    ...("time" in value ? { time: "play" as const } : {}),
    ...("reports" in value ? { reports: decodeReports(value.reports) } : {}),
    ...("skip" in value ? { skip: decodeSkip(value.skip, value.simulationAnchor) } : {}),
    ...("shared" in value
      ? {
          shared: decodeSharedTime(
            value.shared,
            "time" in value ? value.simulationAnchor : undefined,
          ),
        }
      : {}),
    ...("agreement" in value ? { agreement: decodeAgreement(value.agreement) } : {}),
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
  { agreement: _agreement, wait: _over, shared: _closed, ...policy }: TimelineClockPolicy,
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

/**
 * The clock an undo goes on by: the restored one, from the restored moment at `wallTime`. How fast the
 * place can keep up and how often it could not are of now, and are taken back by nothing.
 */
export function undoneClockPolicy(
  current: TimelineClockPolicy,
  { pace: _pace, slowed: _slowed, ...restored }: TimelineClockPolicy,
  simulationTime: bigint,
  wallTime: bigint,
): TimelineClockPolicy {
  const speedPercent = placeSpeedPercent(current);
  // Where time moves with play, the anchor is where the act before took the world, never the wall's.
  const simulationAnchor = restored.time === "play" ? restored.simulationAnchor : simulationTime;
  const next: TimelineClockPolicy = {
    ...restored,
    version: current.version + 1n,
    simulationAnchor,
    wallAnchor: wallTime,
    // The world's clock and the place's start again together, so there is no lost time to make up.
    ...(speedPercent < 100 && { pace: { speedPercent, simulationAnchor, wallAnchor: wallTime } }),
  };
  const slowed = slowedAfter(current, next, wallTime);
  return slowed === undefined ? next : { ...next, slowed };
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
  const {
    time: _time,
    agreement: _agreement,
    wait: _wait,
    shared: _shared,
    skip: _skip,
    reports: _reports,
    ...own
  } = policy;
  return { ...own, running: false };
}

/** The clock of a wait that something ended early: the world stops at `at`, the time it happened. */
export function rousedClockPolicy(
  policy: TimelineClockPolicy,
  wait: ClockWait,
  roused: NonNullable<ClockWait["roused"]>,
): TimelineClockPolicy {
  return {
    ...cutWait(policy, policy.simulationAnchor - roused.at),
    version: policy.version + 1n,
    simulationAnchor: roused.at,
    wait: { ...wait, roused },
  };
}

/** The time `now` earns from an anchor, in whole milliseconds, at `speedPercent` of the clock's speed. */
function earnedFrom(
  policy: TimelineClockPolicy,
  { simulationAnchor, wallAnchor }: Pick<PlacePace, "simulationAnchor" | "wallAnchor">,
  speedPercent: number,
  now: bigint,
): bigint {
  const elapsed = clockRunsOnItsOwn(policy) && now > wallAnchor ? now - wallAnchor : 0n;
  const speed = BigInt(policy.simulationMillisecondsPerWallMillisecond) * BigInt(speedPercent);
  const earned = simulationAnchor + (elapsed * speed) / 100n;
  return earned < SPATIAL_MAX_TIME ? earned : SPATIAL_MAX_TIME;
}

/**
 * The time the world's clock has earned. The earned target is uncapped so an activation budget never
 * discards backlog. It stops at the end of the simulation time range, which 1e6x speed reaches after
 * about 292 years of wall time. Where time moves with play it is where the last act took the world,
 * whatever the wall says.
 */
export function worldEarnedSimulationTime(policy: TimelineClockPolicy, now: bigint): bigint {
  return earnedFrom(policy, policy, 100, now);
}

/** The place's own time: the world's clock, or behind it while the place is slowed or catching up. */
export function clockEarnedSimulationTime(policy: TimelineClockPolicy, now: bigint): bigint {
  const world = worldEarnedSimulationTime(policy, now);
  if (policy.pace === undefined) return world;
  const own = earnedFrom(policy, policy.pace, policy.pace.speedPercent, now);
  return own < world ? own : world;
}

/** Wall milliseconds from `now` until the place's own running time reaches `simulationTime`. */
export function wallMsUntil(
  policy: TimelineClockPolicy,
  simulationTime: bigint,
  now: bigint,
): bigint {
  const speed = BigInt(policy.simulationMillisecondsPerWallMillisecond);
  const until = (earned: bigint, percent: bigint) =>
    simulationTime <= earned
      ? 0n
      : ((simulationTime - earned) * 100n + speed * percent - 1n) / (speed * percent);
  const world = until(worldEarnedSimulationTime(policy, now), 100n);
  if (policy.pace === undefined) return world;
  const { pace } = policy;
  const own = until(earnedFrom(policy, pace, pace.speedPercent, now), BigInt(pace.speedPercent));
  return own > world ? own : world;
}

const later = (left: bigint, right: bigint) => (left > right ? left : right);

/** The place's own time after a control: from its new anchor, or none once it is the world's again. */
function paceAfter(
  policy: TimelineClockPolicy,
  command: ClockCommand,
  world: bigint,
  simulationTime: bigint,
  wallTime: bigint,
): PlacePace | undefined {
  const wallAnchor = later(wallTime, policy.pace?.wallAnchor ?? policy.wallAnchor);
  if (command.type === SET_PLACE_SPEED) {
    const { speedPercent } = command;
    // Speeding up, the place kept on living between the decision and this record of it, however long
    // that took: time lost here would have to be made up again, and it would never be done.
    const lived =
      speedPercent >= 100 || speedPercent > placeSpeedPercent(policy)
        ? clockEarnedSimulationTime(policy, wallTime)
        : simulationTime;
    const reached = later(later(command.placeTime, simulationTime), lived);
    // Its own time has met the world's clock, or was never behind it.
    if (speedPercent >= 100 && reached >= world) return undefined;
    return {
      speedPercent,
      simulationAnchor: reached < world ? reached : world,
      wallAnchor,
    };
  }
  if (policy.pace === undefined) return undefined;
  const slowest =
    command.type === "SetClockPolicy"
      ? (command.slowestSpeedPercent ?? slowestSpeedPercent(policy))
      : 1;
  return {
    speedPercent: Math.max(policy.pace.speedPercent, slowest),
    simulationAnchor: later(simulationTime, clockEarnedSimulationTime(policy, wallTime)),
    wallAnchor,
  };
}

export function transitionTimelineClockPolicy(
  policy: TimelineClockPolicy,
  command: ClockCommand,
  simulationTime: bigint,
  wallTime: bigint,
  /** When the control really comes, where `wallTime` is an earlier anchor that time stops at. */
  changedAt = wallTime,
): TimelineClockPolicy {
  // Where time moves with play, whatever stops the clock stops it here: what is left of an act's or a
  // wait's time is not lived through.
  const world =
    policy.time === "play"
      ? simulationTime
      : later(simulationTime, worldEarnedSimulationTime(policy, wallTime));
  const pace = paceAfter(policy, command, world, simulationTime, wallTime);
  const { pace: _pace, slowed: _slowed, shared: _closed, ...held } = policy;
  const next: TimelineClockPolicy = {
    ...held,
    ...(policy.time !== "play" && policy.shared && { shared: policy.shared }),
    version: policy.version + 1n,
    running:
      command.type === "ResumeWorld" ||
      ((command.type === "SetClockPolicy" || command.type === SET_PLACE_SPEED) && policy.running),
    simulationAnchor: world,
    wallAnchor: later(wallTime, policy.wallAnchor),
    ...(command.type === "SetClockPolicy"
      ? {
          simulationMillisecondsPerWallMillisecond:
            command.simulationMillisecondsPerWallMillisecond,
          catchUpCapMs: command.catchUpCapMs,
          ...(command.forkPauseBoundMs === undefined
            ? {}
            : { forkPauseBoundMs: command.forkPauseBoundMs }),
          ...(command.slowestSpeedPercent === undefined
            ? {}
            : { slowestSpeedPercent: command.slowestSpeedPercent }),
        }
      : {}),
    ...(pace === undefined ? {} : { pace }),
  };
  const slowed = slowedAfter(policy, next, changedAt);
  return slowed === undefined ? next : { ...next, slowed };
}

/**
 * A place's clock once the world's was changed in another place of it: the world's clock is the same
 * in both, and the place keeps the time it has lived and its own speed.
 */
export function followedClockPolicy(
  policy: TimelineClockPolicy,
  world: TimelineClockPolicy,
  simulationTime: bigint,
): TimelineClockPolicy {
  const { pace, slowed: _slowed, shared: _closed, ...held } = policy;
  const next: TimelineClockPolicy = {
    ...held,
    // What the players here are busy with is this place's own.
    ...(policy.time !== "play" && policy.shared && { shared: policy.shared }),
    version: policy.version + 1n,
    running: world.running,
    // Where time moves with play, each place's stands where play there took it.
    simulationAnchor: policy.time === "play" ? simulationTime : world.simulationAnchor,
    wallAnchor: world.wallAnchor,
    simulationMillisecondsPerWallMillisecond: world.simulationMillisecondsPerWallMillisecond,
    catchUpCapMs: world.catchUpCapMs,
    ...(world.forkPauseBoundMs === undefined ? {} : { forkPauseBoundMs: world.forkPauseBoundMs }),
    ...(world.slowestSpeedPercent === undefined
      ? {}
      : { slowestSpeedPercent: world.slowestSpeedPercent }),
    ...(pace && {
      pace: {
        speedPercent: Math.max(pace.speedPercent, slowestSpeedPercent(world)),
        simulationAnchor: later(
          simulationTime,
          clockEarnedSimulationTime(policy, world.wallAnchor),
        ),
        wallAnchor: later(world.wallAnchor, pace.wallAnchor),
      },
    }),
  };
  const slowed = slowedAfter(policy, next, world.wallAnchor);
  return slowed === undefined ? next : { ...next, slowed };
}

/** The count of slow spells once `next` follows `policy`: a spell ends, begins or goes on. */
function slowedAfter(policy: TimelineClockPolicy, next: TimelineClockPolicy, wallTime: bigint) {
  const slow = runsSlow(next);
  if (slow === runsSlow(policy)) return policy.slowed;
  const { times, wallMs } = slowedSpells(policy, wallTime);
  return slow
    ? { times: times + 1n, wallMs, since: wallTime }
    : { times, wallMs, since: policy.slowed?.since ?? wallTime };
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
