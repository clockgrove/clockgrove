// package-export: *

import { decodeOpaqueId, type ObjectId, type SimTimeMs } from "@clockgrove/contracts";
import { DomainValidationError } from "./actor-process.js";
import type { ContainmentPayload } from "./commands/containment-commands.js";
import { findEntity } from "./entity-list.js";
import { type EnvironmentPolicy, EnvironmentValidationError } from "./environment/environment.js";
import { type Attempt, stopAtFirst, together } from "./faults.js";
import { regionContains } from "./spatial/region.js";
import type { WorldBehaviorPolicy, WorldState } from "./world.js";

export type SurfaceModality = "sight" | "smell";
export interface SurfaceBand {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  /** The modalities to which this band is a standing signal. */
  readonly senses?: readonly SurfaceModality[];
}
export type SurfaceRecovery =
  | { readonly driver: "none" }
  | { readonly driver: "time"; readonly amount: number; readonly periodMs: bigint }
  | { readonly driver: "rain"; readonly amount: number; readonly periodMs: bigint }
  | {
      readonly driver: "growth";
      readonly amount: number;
      readonly periodMs: bigint;
      readonly lightBands: readonly string[];
    };
export interface SurfaceChannel {
  readonly id: string;
  readonly max: number;
  readonly carried: boolean;
  readonly bands: readonly SurfaceBand[];
  readonly recovery: SurfaceRecovery;
}
export type SurfaceHost =
  | { readonly kind: "object"; readonly objectId: ObjectId }
  | { readonly kind: "region"; readonly regionId: string };
export interface SurfaceZoneChannel {
  readonly channel: string;
  readonly initial: number;
}
export interface SurfaceZone {
  readonly id: string;
  readonly host: SurfaceHost;
  readonly channels: readonly SurfaceZoneChannel[];
  readonly markCapacity: number;
  /** An interaction applied to every actor entering the region host (a worn path, tracked mud). */
  readonly traffic?: string;
}
export interface SurfaceEffect {
  readonly channel: string;
  readonly kind: "add" | "pickup" | "deposit";
  readonly amount: number;
}
export interface SurfaceInteraction {
  readonly id: string;
  readonly effects: readonly SurfaceEffect[];
  readonly leavesMark: boolean;
}
export interface SurfacePolicy {
  readonly schemaVersion: 1;
  readonly budgets: { readonly zones: number; readonly marksPerZone: number };
  readonly channels: readonly SurfaceChannel[];
  readonly zones: readonly SurfaceZone[];
  readonly interactions: readonly SurfaceInteraction[];
  /** What each archetype can perceive, matched exactly against the entity's `archetypeId`. */
  readonly senses?: readonly {
    readonly archetypeId: string;
    readonly modalities: readonly SurfaceModality[];
  }[];
}
export interface SurfaceChannelState {
  readonly channel: string;
  readonly value: number;
  readonly remainder: bigint;
  readonly settledAt: SimTimeMs;
}
export interface SurfaceMark {
  readonly actorId: ObjectId;
  readonly interactionId: string;
  readonly at: SimTimeMs;
  readonly intensity: number;
  readonly point: { readonly u: number; readonly v: number };
}
export interface SurfaceZoneState {
  readonly zoneId: string;
  readonly channels: readonly SurfaceChannelState[];
  readonly marks: readonly SurfaceMark[];
}
export interface SurfaceCarried {
  readonly objectId: ObjectId;
  readonly channel: string;
  readonly amount: number;
}
export interface SurfaceState {
  readonly zones: readonly SurfaceZoneState[];
  readonly carried: readonly SurfaceCarried[];
}

export type SurfaceInteractPayload = ContainmentPayload<"surface.interact">;
export type SurfaceRepairPayload = ContainmentPayload<"surface.repair">;

export interface SurfaceInteractedPayload {
  readonly actorId: ObjectId;
  readonly zoneId: string;
  readonly interactionId: string;
  readonly intensity: number;
  readonly point: { readonly u: number; readonly v: number };
  readonly channels: readonly SurfaceChannelState[];
  readonly carried: readonly { readonly channel: string; readonly amount: number }[];
  readonly mark: SurfaceMark | null;
  readonly folded: SurfaceMark | null;
}
export interface SurfaceBandCrossedPayload {
  readonly zoneId: string;
  readonly channel: string;
  readonly value: number;
  readonly remainder: bigint;
  readonly bands: readonly string[];
  readonly previousBands: readonly string[];
}
/** A rain channel settled where the rain the world holds changes; rides on the weather event. */
export interface SurfaceRainSettlement {
  readonly zoneId: string;
  readonly channel: string;
  readonly value: number;
  readonly remainder: bigint;
}
export interface SurfaceRepairedPayload {
  readonly zoneId: string;
  readonly reason: string;
  readonly removed: readonly { readonly channel: string; readonly amount: number }[];
}
export interface SurfaceCarriedDrainedPayload {
  readonly actorId: ObjectId;
  readonly removed: readonly { readonly channel: string; readonly amount: number }[];
  readonly cause: "died";
}
export type SurfaceEventData =
  | {
      readonly type: "surface.carried-drained";
      readonly payload: SurfaceCarriedDrainedPayload;
    }
  | {
      readonly type: "surface.interacted";
      readonly payload: SurfaceInteractedPayload;
    }
  | {
      readonly type: "surface.band-crossed";
      readonly payload: SurfaceBandCrossedPayload;
    }
  | {
      readonly type: "surface.repaired";
      readonly payload: SurfaceRepairedPayload;
    };

// decision: these ceilings bound per-instant work like the 64-entry policy lists.
export const MAX_SURFACE_ZONES = 256;
export const MAX_SURFACE_CHANNELS = 16;
export const MAX_SURFACE_BANDS = 16;
export const MAX_SURFACE_INTERACTIONS = 64;
export const MAX_SURFACE_MARKS = 32;
export const MAX_SURFACE_EFFECTS = 8;
const MAX_CHANNEL_VALUE = 1_000_000;
const MAX_INTENSITY = 10_000;
const MAX_TIME = (1n << 63n) - 1n;
const MAX_DURATION = 1n << 53n;
// floor(2^53 / 10000): keeps the rain remainder (below periodMs * 10000) under the state bound.
const MAX_RAIN_PERIOD = 900_719_925_474n;
const FULL_RAIN = 10_000n;
const MAX_LIGHT_BANDS = 64;
const BUDGET_CHECK = "surface.budget@1";
const BUDGET_MESSAGE = `surface budget exceeded (${BUDGET_CHECK})`;

function bad(path: string, message = "invalid surface declaration"): never {
  throw new EnvironmentValidationError(path, message);
}
function overBudget(path: string): never {
  throw new EnvironmentValidationError(path, BUDGET_MESSAGE, BUDGET_CHECK);
}
function record(
  value: unknown,
  keys: readonly string[],
  path: string,
  optional: readonly string[] = [],
  attempt: Attempt = stopAtFirst,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) bad(path);
  const raw = value as Record<string, unknown>;
  const wrong = [
    ...keys.filter((key) => !Object.hasOwn(raw, key)),
    ...Object.keys(raw).filter((key) => !keys.includes(key) && !optional.includes(key)),
  ];
  // The record is named as it always was, then each of its fields at fault.
  if (wrong.length > 0) attempt(() => bad(path));
  for (const key of wrong) attempt(() => bad(`${path}.${key}`));
  return raw;
}
function modalities(value: unknown, path: string): void {
  const seen = new Set<unknown>();
  together<void>((attempt) => {
    array(value, 1, 2, path).forEach((modality, k) => {
      if ((modality !== "sight" && modality !== "smell") || seen.has(modality))
        attempt(() => bad(`${path}[${k}]`));
      seen.add(modality);
    });
  });
}
function name(value: unknown, path: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 512 ||
    value.trim() !== value
  )
    bad(path);
  return value;
}
function int(value: unknown, min: number, max: number, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    bad(path);
  return value;
}
function array(value: unknown, min: number, max: number, path: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) bad(path);
  return value;
}
function time(value: unknown, path: string): SimTimeMs {
  if (typeof value !== "bigint" || value < 0n || value > MAX_TIME) bad(path);
  return value as SimTimeMs;
}
function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** What the rest of the policy reads of a channel; a part at fault is absent. */
interface ReadChannel {
  readonly max: number | undefined;
  readonly carried: boolean | undefined;
}

export function validateSurfacePolicy(value: unknown): asserts value is SurfacePolicy {
  together<void>((attempt) => checkSurfaces(value, "policy.surfaces", attempt));
}

function checkSurfaces(value: unknown, root: string, attempt: Attempt): void {
  const raw = record(
    value,
    ["schemaVersion", "budgets", "channels", "zones", "interactions"],
    root,
    ["senses"],
    attempt,
  );
  if (raw.schemaVersion !== 1) attempt(() => bad(`${root}.schemaVersion`));
  const budgets = attempt(() => {
    const at = `${root}.budgets`;
    const given = record(raw.budgets, ["zones", "marksPerZone"], at, [], attempt);
    return {
      zones: attempt(() => int(given.zones, 1, MAX_SURFACE_ZONES, `${at}.zones`)),
      marks: attempt(() => int(given.marksPerZone, 0, MAX_SURFACE_MARKS, `${at}.marksPerZone`)),
    };
  });
  /** Checks each entry of a list; false when one, or the list, could not be read. */
  const every = (
    key: string,
    most: number,
    check: (candidate: unknown, path: string) => void,
    before?: (entries: readonly unknown[]) => void,
  ) =>
    attempt(() => {
      const entries = array(raw[key], 0, most, `${root}.${key}`);
      before?.(entries);
      return entries
        .map((candidate, i) =>
          attempt(() => {
            check(candidate, `${root}.${key}[${i}]`);
            return true;
          }),
        )
        .every(Boolean);
    }) === true;

  const channels = new Map<string, ReadChannel>();
  const channelsRead = every("channels", MAX_SURFACE_CHANNELS, (candidate, path) =>
    checkChannel(candidate, path, channels),
  );
  /** A channel by its name, which is at fault only while all of them could be read. */
  const channelOf = (id: unknown, path: string): ReadChannel | undefined => {
    const channel = channels.get(name(id, path));
    if (channel === undefined && channelsRead) bad(path);
    return channel;
  };
  const zoneIds = new Set<string>();
  const traffic: { path: string; zone: Record<string, unknown> }[] = [];
  every(
    "zones",
    MAX_SURFACE_ZONES,
    (candidate, path) => {
      const zone = checkZone(candidate, path, zoneIds, channelOf, budgets?.marks);
      if (Object.hasOwn(zone, "traffic")) traffic.push({ path, zone });
    },
    (zones) => {
      if (budgets?.zones !== undefined && zones.length > budgets.zones)
        attempt(() => overBudget(`${root}.zones`));
    },
  );
  const interactionIds = new Set<string>();
  const effectChannels = new Map<string, readonly string[]>();
  const interactionsRead = every("interactions", MAX_SURFACE_INTERACTIONS, (candidate, path) => {
    const { id, used } = checkInteraction(candidate, path, interactionIds, channelOf);
    effectChannels.set(id, used);
  });
  if (Object.hasOwn(raw, "senses")) {
    const archetypes = new Set<string>();
    every("senses", 64, (candidate, path) => checkSense(candidate, path, archetypes));
  }
  for (const { path, zone } of traffic) {
    const used = effectChannels.get(zone.traffic as string);
    const host = zone.host as { kind: string };
    const has = (zone.channels as { channel: string }[]).map((c) => c.channel);
    if (
      host.kind !== "region" ||
      (used === undefined ? interactionsRead : used.some((c) => !has.includes(c)))
    )
      attempt(() => bad(`${path}.traffic`));
  }
}

/** A name that no earlier entry has. */
function newName(value: unknown, path: string, taken: { has(name: string): boolean }): string {
  const found = name(value, path);
  if (taken.has(found)) bad(path);
  return found;
}

function checkChannel(value: unknown, path: string, channels: Map<string, ReadChannel>): void {
  together<void>((attempt) => {
    const fields = ["id", "max", "carried", "bands", "recovery"];
    const entry = record(value, fields, path, [], attempt);
    const id = attempt(() => newName(entry.id, `${path}.id`, channels));
    const max = attempt(() => int(entry.max, 1, MAX_CHANNEL_VALUE, `${path}.max`));
    const carried = typeof entry.carried === "boolean" ? entry.carried : undefined;
    if (carried === undefined) attempt(() => bad(`${path}.carried`));
    if (id !== undefined) channels.set(id, { max, carried });
    const names = new Set<string>();
    attempt(() => {
      array(entry.bands, 1, MAX_SURFACE_BANDS, `${path}.bands`).forEach((band, k) =>
        attempt(() => {
          const at = `${path}.bands[${k}]`;
          const b = record(band, ["name", "min", "max"], at, ["senses"], attempt);
          if (Object.hasOwn(b, "senses")) attempt(() => modalities(b.senses, `${at}.senses`));
          attempt(() => names.add(newName(b.name, `${at}.name`, names)));
          const most = max ?? MAX_CHANNEL_VALUE;
          const min = attempt(() => int(b.min, 0, most, `${at}.min`));
          int(b.max, min ?? 0, most, `${at}.max`);
        }),
      );
    });
    checkRecovery(entry.recovery, `${path}.recovery`);
  });
}

function checkRecovery(value: unknown, path: string): void {
  together<void>((attempt) => {
    const driver =
      value !== null && typeof value === "object"
        ? (value as Record<string, unknown>).driver
        : undefined;
    if (driver !== "time" && driver !== "rain" && driver !== "growth") {
      const r = record(value, ["driver"], path, [], attempt);
      if (r.driver !== "none") bad(`${path}.driver`);
      return;
    }
    const grows = driver === "growth";
    const fields = ["driver", "amount", "periodMs", ...(grows ? ["lightBands"] : [])];
    const r = record(value, fields, path, [], attempt);
    attempt(() => int(r.amount, 1, Number.MAX_SAFE_INTEGER, `${path}.amount`));
    const limit = driver === "rain" ? MAX_RAIN_PERIOD : MAX_DURATION;
    if (typeof r.periodMs !== "bigint" || r.periodMs <= 0n || r.periodMs > limit)
      attempt(() => bad(`${path}.periodMs`));
    if (!grows) return;
    const seen = new Set<string>();
    array(r.lightBands, 1, MAX_LIGHT_BANDS, `${path}.lightBands`).forEach((band, k) =>
      attempt(() => seen.add(newName(band, `${path}.lightBands[${k}]`, seen))),
    );
  });
}

type ChannelOf = (id: unknown, path: string) => ReadChannel | undefined;

function checkZone(
  value: unknown,
  path: string,
  zoneIds: Set<string>,
  channelOf: ChannelOf,
  markBudget: number | undefined,
): Record<string, unknown> {
  return together<Record<string, unknown>>((attempt) => {
    const fields = ["id", "host", "channels", "markCapacity"];
    const entry = record(value, fields, path, ["traffic"], attempt);
    attempt(() => zoneIds.add(newName(entry.id, `${path}.id`, zoneIds)));
    attempt(() => checkHost(entry.host, `${path}.host`));
    const seen = new Set<unknown>();
    attempt(() => {
      array(entry.channels, 1, MAX_SURFACE_CHANNELS, `${path}.channels`).forEach((zc, k) =>
        attempt(() => {
          const at = `${path}.channels[${k}]`;
          const c = record(zc, ["channel", "initial"], at, [], attempt);
          const channel = attempt(() => {
            const channel = channelOf(c.channel, `${at}.channel`);
            if (seen.has(c.channel)) bad(`${at}.channel`);
            seen.add(c.channel);
            return channel;
          });
          int(c.initial, 0, channel?.max ?? MAX_CHANNEL_VALUE, `${at}.initial`);
        }),
      );
    });
    attempt(() => {
      const capacity = int(entry.markCapacity, 0, MAX_SURFACE_MARKS, `${path}.markCapacity`);
      if (markBudget !== undefined && capacity > markBudget) overBudget(`${path}.markCapacity`);
    });
    if (Object.hasOwn(entry, "traffic")) attempt(() => name(entry.traffic, `${path}.traffic`));
    return entry;
  });
}

function checkHost(value: unknown, path: string): void {
  together<void>((attempt) => {
    if (value !== null && typeof value === "object" && "kind" in value && value.kind === "object") {
      const h = record(value, ["kind", "objectId"], path, [], attempt);
      try {
        decodeOpaqueId(h.objectId, "ObjectId");
      } catch {
        bad(`${path}.objectId`);
      }
    } else {
      const h = record(value, ["kind", "regionId"], path, [], attempt);
      if (h.kind !== "region") bad(`${path}.kind`);
      name(h.regionId, `${path}.regionId`);
    }
  });
}

function checkInteraction(
  value: unknown,
  path: string,
  ids: Set<string>,
  channelOf: ChannelOf,
): { id: string; used: readonly string[] } {
  return together<{ id: string; used: readonly string[] }>((attempt) => {
    const entry = record(value, ["id", "effects", "leavesMark"], path, [], attempt);
    const id = attempt(() => newName(entry.id, `${path}.id`, ids));
    if (id !== undefined) ids.add(id);
    if (typeof entry.leavesMark !== "boolean") attempt(() => bad(`${path}.leavesMark`));
    const used: string[] = [];
    array(entry.effects, 1, MAX_SURFACE_EFFECTS, `${path}.effects`).forEach((effect, k) =>
      attempt(() => {
        const at = `${path}.effects[${k}]`;
        const e = record(effect, ["channel", "kind", "amount"], at, [], attempt);
        const channel = attempt(() => channelOf(e.channel, `${at}.channel`));
        used.push(e.channel as string);
        if (
          (e.kind !== "add" && e.kind !== "pickup" && e.kind !== "deposit") ||
          (e.kind === "add") === channel?.carried
        )
          attempt(() => bad(`${at}.kind`));
        int(e.amount, 1, MAX_CHANNEL_VALUE, `${at}.amount`);
      }),
    );
    return { id, used };
  });
}

function checkSense(value: unknown, path: string, archetypes: Set<string>): void {
  together<void>((attempt) => {
    const entry = record(value, ["archetypeId", "modalities"], path, [], attempt);
    attempt(() => archetypes.add(newName(entry.archetypeId, `${path}.archetypeId`, archetypes)));
    modalities(entry.modalities, `${path}.modalities`);
  });
}

function stateBad(path: string): never {
  throw new EnvironmentValidationError(path, "invalid surface state");
}
function carriedOrder(left: SurfaceCarried, right: SurfaceCarried): number {
  return compare(left.objectId, right.objectId) || compare(left.channel, right.channel);
}
function validateMark(value: unknown, path: string): void {
  const raw = record(value, ["actorId", "interactionId", "at", "intensity", "point"], path);
  try {
    decodeOpaqueId(raw.actorId, "ObjectId");
  } catch {
    stateBad(`${path}.actorId`);
  }
  name(raw.interactionId, `${path}.interactionId`);
  time(raw.at, `${path}.at`);
  int(raw.intensity, 1, MAX_INTENSITY, `${path}.intensity`);
  const point = record(raw.point, ["u", "v"], `${path}.point`);
  int(point.u, 0, MAX_INTENSITY, `${path}.point.u`);
  int(point.v, 0, MAX_INTENSITY, `${path}.point.v`);
}

export function validateSurfaceState(value: unknown): asserts value is SurfaceState {
  const root = "state.surfaces";
  const raw = record(value, ["zones", "carried"], root);
  array(raw.zones, 0, MAX_SURFACE_ZONES, `${root}.zones`).forEach((candidate, i) => {
    const path = `${root}.zones[${i}]`;
    const zone = record(candidate, ["zoneId", "channels", "marks"], path);
    name(zone.zoneId, `${path}.zoneId`);
    array(zone.channels, 1, MAX_SURFACE_CHANNELS, `${path}.channels`).forEach((channel, k) => {
      const channelPath = `${path}.channels[${k}]`;
      const c = record(channel, ["channel", "value", "remainder", "settledAt"], channelPath);
      name(c.channel, `${channelPath}.channel`);
      int(c.value, 0, MAX_CHANNEL_VALUE, `${channelPath}.value`);
      if (typeof c.remainder !== "bigint" || c.remainder < 0n || c.remainder >= MAX_DURATION)
        stateBad(`${channelPath}.remainder`);
      time(c.settledAt, `${channelPath}.settledAt`);
    });
    array(zone.marks, 0, MAX_SURFACE_MARKS, `${path}.marks`).forEach((mark, k) =>
      validateMark(mark, `${path}.marks[${k}]`),
    );
  });
  let previous: SurfaceCarried | undefined;
  array(raw.carried, 0, Number.MAX_SAFE_INTEGER, `${root}.carried`).forEach((candidate, i) => {
    const path = `${root}.carried[${i}]`;
    const entry = record(candidate, ["objectId", "channel", "amount"], path);
    try {
      decodeOpaqueId(entry.objectId, "ObjectId");
    } catch {
      stateBad(`${path}.objectId`);
    }
    name(entry.channel, `${path}.channel`);
    int(entry.amount, 1, Number.MAX_SAFE_INTEGER, `${path}.amount`);
    const current = entry as unknown as SurfaceCarried;
    if (previous !== undefined && carriedOrder(previous, current) >= 0) stateBad(path);
    previous = current;
  });
}

export function surfaceBands(channel: SurfaceChannel, value: number): readonly string[] {
  return channel.bands.filter((band) => value >= band.min && value <= band.max).map((b) => b.name);
}

interface RecoveryClock {
  /** Recovery weight accrued over [0, t). */
  readonly cumulative: (t: bigint) => bigint;
  /** Smallest t with cumulative(t) >= target (target > 0), or null when never. */
  readonly invert: (target: bigint) => bigint | null;
  readonly divisor: bigint;
}
interface ClockSegment {
  readonly duration: bigint;
  readonly weight: bigint;
}

function cycleClock(segments: readonly ClockSegment[], divisor: bigint): RecoveryClock {
  const length = segments.reduce((sum, s) => sum + s.duration, 0n);
  const integral = segments.reduce((sum, s) => sum + s.duration * s.weight, 0n);
  return {
    divisor,
    cumulative(t) {
      let rest = t % length;
      let total = (t / length) * integral;
      for (const s of segments) {
        const part = rest < s.duration ? rest : s.duration;
        total += part * s.weight;
        rest -= part;
        if (rest === 0n) break;
      }
      return total;
    },
    invert(target) {
      if (integral === 0n) return null;
      const cycles = (target - 1n) / integral;
      let rest = target - cycles * integral;
      let at = cycles * length;
      for (const s of segments) {
        const span = s.duration * s.weight;
        if (span >= rest) return at + (rest + s.weight - 1n) / s.weight;
        rest -= span;
        at += s.duration;
      }
      return null;
    },
  };
}

/**
 * The rain the world holds over its schedule: a `world.weather.set` intensity that differs from the
 * authored segment's, in force until the next weather boundary. Absent when the sky follows the
 * schedule. Rain channels settle whenever a hold begins or ends (on `weather.changed` and on the
 * `weather.transitioned` that ends it), so every unsettled span lies inside one regime.
 */
export interface SurfaceRainHold {
  readonly rainIntensity: number;
  readonly until: SimTimeMs;
}

export function surfaceRainHold(
  state: Pick<WorldState, "weather" | "environment">,
  environment?: EnvironmentPolicy,
): SurfaceRainHold | undefined {
  const record = state.environment;
  if (environment === undefined || record === undefined) return undefined;
  const scheduled = environment.weatherSegments?.[record.segmentIndex]?.rainIntensity ?? 0;
  return state.weather.rainIntensity === scheduled
    ? undefined
    : { rainIntensity: state.weather.rainIntensity, until: record.nextWeatherBoundary };
}

/** The schedule's clock with a constant held weight before `until`; exact for spans after the hold began. */
function heldClock(schedule: RecoveryClock, hold: SurfaceRainHold): RecoveryClock {
  const until = hold.until as bigint;
  const weight = BigInt(hold.rainIntensity);
  const atUntil = schedule.cumulative(until);
  return {
    divisor: schedule.divisor,
    cumulative: (t) => (t < until ? atUntil - weight * (until - t) : schedule.cumulative(t)),
    invert(target) {
      if (target > atUntil) return schedule.invert(target);
      return weight === 0n ? until : until - (atUntil - target) / weight;
    },
  };
}

function recoveryClock(
  recovery: Exclude<SurfaceRecovery, { readonly driver: "none" }>,
  environment: EnvironmentPolicy | undefined,
  hold?: SurfaceRainHold,
): RecoveryClock {
  if (recovery.driver === "time")
    return cycleClock([{ duration: 1n, weight: 1n }], recovery.periodMs);
  if (environment === undefined)
    throw new DomainValidationError("environment", "surface driver requires an environment");
  if (recovery.driver === "rain") {
    const schedule = cycleClock(
      environment.weatherSegments?.map((s) => ({
        duration: s.durationMs,
        weight: BigInt(s.rainIntensity ?? 0),
      })) ?? [{ duration: 1n, weight: 0n }],
      recovery.periodMs * FULL_RAIN,
    );
    return hold === undefined ? schedule : heldClock(schedule, hold);
  }
  const phases = environment.phases!;
  return cycleClock(
    phases.map((phase, i) => ({
      duration: (phases[i + 1]?.startMs ?? environment.dayLengthMs!) - phase.startMs,
      weight: recovery.lightBands.includes(phase.lightBand) ? 1n : 0n,
    })),
    recovery.periodMs,
  );
}

export function surfaceValueAt(
  channel: SurfaceChannel,
  entry: SurfaceChannelState,
  at: SimTimeMs,
  environment?: EnvironmentPolicy,
  hold?: SurfaceRainHold,
): { value: number; remainder: bigint } {
  if (channel.recovery.driver === "none" || entry.value === 0)
    return { value: entry.value, remainder: 0n };
  if (at < entry.settledAt)
    throw new DomainValidationError("at", "surface cannot settle before its last settlement");
  const clock = recoveryClock(channel.recovery, environment, hold);
  const total =
    (clock.cumulative(at) - clock.cumulative(entry.settledAt)) * BigInt(channel.recovery.amount) +
    entry.remainder;
  const drop = total / clock.divisor;
  const value = BigInt(entry.value) - drop;
  if (value <= 0n) return { value: 0, remainder: 0n };
  return { value: Number(value), remainder: total % clock.divisor };
}

export function nextSurfaceCrossing(
  channel: SurfaceChannel,
  entry: SurfaceChannelState,
  environment?: EnvironmentPolicy,
  hold?: SurfaceRainHold,
): SimTimeMs | null {
  const recovery = channel.recovery;
  if (recovery.driver === "none" || entry.value === 0) return null;
  let target = -1;
  for (const band of channel.bands)
    for (const candidate of [band.min - 1, band.max])
      if (candidate >= 0 && candidate < entry.value && candidate > target) target = candidate;
  if (target < 0) return null;
  const clock = recoveryClock(recovery, environment, hold);
  const amount = BigInt(recovery.amount);
  const numerator = BigInt(entry.value - target) * clock.divisor - entry.remainder;
  const weight = (numerator + amount - 1n) / amount;
  const at = clock.invert(clock.cumulative(entry.settledAt) + weight);
  return at === null || at > MAX_TIME ? null : (at as SimTimeMs);
}

export function dueSurfaceCrossings(
  policy: SurfacePolicy,
  state: SurfaceState,
  environment?: EnvironmentPolicy,
  hold?: SurfaceRainHold,
): { time: SimTimeMs; crossings: readonly { zoneId: string; channel: string }[] } | null {
  const found: { time: SimTimeMs; zoneId: string; channel: string }[] = [];
  for (const [i, zone] of state.zones.entries())
    for (const entry of zone.channels) {
      const channel = policy.channels.find((candidate) => candidate.id === entry.channel);
      const at =
        channel === undefined ? null : nextSurfaceCrossing(channel, entry, environment, hold);
      if (at !== null)
        found.push({ time: at, zoneId: policy.zones[i]!.id, channel: entry.channel });
    }
  if (found.length === 0) return null;
  const time = found.reduce((least, f) => (f.time < least ? f.time : least), found[0]!.time);
  return {
    time,
    crossings: found
      .filter((f) => f.time === time)
      .map(({ zoneId, channel }) => ({ zoneId, channel })),
  };
}

function declared(policy: SurfacePolicy, id: string): SurfaceChannel {
  const channel = policy.channels.find((candidate) => candidate.id === id);
  if (channel === undefined)
    throw new DomainValidationError("channel", "surface channel is not declared");
  return channel;
}
function zoneIndex(policy: SurfacePolicy, state: SurfaceState, zoneId: string): number {
  const index = policy.zones.findIndex((zone) => zone.id === zoneId);
  if (index < 0 || state.zones[index]?.zoneId !== zoneId)
    throw new DomainValidationError("zoneId", "surface zone is not declared");
  return index;
}

/**
 * Settles every rain-driven channel with a value at `at` under the rain in force before the weather
 * event, for a `weather.changed` that changes the rain or a `weather.transitioned` that ends a hold.
 */
export function planSurfaceRainSettlement(
  policy: SurfacePolicy,
  state: WorldState,
  at: SimTimeMs,
  environment?: EnvironmentPolicy,
): readonly SurfaceRainSettlement[] {
  const hold = surfaceRainHold(state, environment);
  const settled: SurfaceRainSettlement[] = [];
  for (const [i, zone] of (state.surfaces?.zones ?? []).entries())
    for (const entry of zone.channels) {
      const channel = policy.channels.find((candidate) => candidate.id === entry.channel);
      if (channel?.recovery.driver !== "rain" || entry.value === 0) continue;
      const { value, remainder } = surfaceValueAt(channel, entry, at, environment, hold);
      settled.push({ zoneId: policy.zones[i]!.id, channel: entry.channel, value, remainder });
    }
  return settled;
}

export function reduceSurfaceRainSettlement(
  state: WorldState,
  at: SimTimeMs,
  settled: readonly SurfaceRainSettlement[],
): SurfaceState {
  const surfaces = state.surfaces;
  if (surfaces === undefined)
    throw new DomainValidationError("event.surfaces", "world has no surface state");
  let zones = surfaces.zones;
  for (const entry of settled) {
    const index = zones.findIndex((zone) => zone.zoneId === entry.zoneId);
    const zone = zones[index];
    if (zone === undefined || !zone.channels.some((c) => c.channel === entry.channel))
      throw new DomainValidationError("event.surfaces", "unknown surface zone or channel");
    if (!Number.isSafeInteger(entry.value) || entry.value < 0 || entry.remainder < 0n)
      throw new DomainValidationError("event.surfaces", "invalid settled surface value");
    zones = zones.map((candidate, k) =>
      k !== index
        ? candidate
        : {
            ...candidate,
            channels: candidate.channels.map((c) =>
              c.channel === entry.channel
                ? { ...c, value: entry.value, remainder: entry.remainder, settledAt: at }
                : c,
            ),
          },
    );
  }
  return { ...surfaces, zones };
}

export function planSurfaceCrossing(
  policy: SurfacePolicy,
  state: SurfaceState,
  zoneId: string,
  channelId: string,
  at: SimTimeMs,
  environment?: EnvironmentPolicy,
  hold?: SurfaceRainHold,
): SurfaceBandCrossedPayload {
  const zone = state.zones[zoneIndex(policy, state, zoneId)]!;
  const entry = zone.channels.find((candidate) => candidate.channel === channelId);
  if (entry === undefined)
    throw new DomainValidationError("channel", "surface channel is not on the zone");
  const channel = declared(policy, channelId);
  const settled = surfaceValueAt(channel, entry, at, environment, hold);
  return {
    zoneId,
    channel: channelId,
    value: settled.value,
    remainder: settled.remainder,
    bands: surfaceBands(channel, settled.value),
    previousBands: surfaceBands(channel, entry.value),
  };
}

type Refusal = { ok: false; path: string; check: string };
const refuse = (path: string, check: string): Refusal => ({ ok: false, path, check });

export function planSurfaceInteraction(
  policy: SurfacePolicy,
  state: WorldState,
  payload: Pick<SurfaceInteractPayload, "zoneId" | "interactionId" | "intensity" | "point"> & {
    readonly actorId: ObjectId;
  },
  at: SimTimeMs,
  environment?: EnvironmentPolicy,
): { ok: true; payload: SurfaceInteractedPayload } | Refusal {
  const surfaces = state.surfaces;
  const index = policy.zones.findIndex((zone) => zone.id === payload.zoneId);
  if (surfaces === undefined || index < 0) return refuse("payload.zoneId", "surface.zone@1");
  const zone = policy.zones[index]!;
  const interaction = policy.interactions.find(
    (candidate) => candidate.id === payload.interactionId,
  );
  if (
    interaction === undefined ||
    interaction.effects.some((e) => !zone.channels.some((c) => c.channel === e.channel))
  )
    return refuse("payload.interactionId", "surface.interaction@1");
  const actor = findEntity(state.entities, payload.actorId);
  if (actor === undefined) return refuse("payload.actorId", "surface.actor@1");
  if (zone.host.kind === "object") {
    const hostId = zone.host.objectId;
    const host = findEntity(state.entities, hostId);
    // A retired host stays in `entities`; its zone is gone for interactions all the same.
    if (host === undefined || (host.lifecycle !== undefined && host.lifecycle.status !== "active"))
      return refuse("payload.zoneId", "surface.zone@1");
    if (host.spaceId !== actor.spaceId) return refuse("payload.actorId", "surface.reach@1");
  } else {
    const regionId = zone.host.regionId;
    const region = state.spatialRegions?.find((candidate) => candidate.regionId === regionId);
    if (
      region === undefined ||
      region.frameId !== actor.pose.frameId ||
      region.frameVersion !== actor.pose.frameVersion ||
      !regionContains(region, actor.pose.coordinates)
    )
      return refuse("payload.actorId", "surface.reach@1");
  }
  return {
    ok: true,
    payload: applyInteraction(
      policy,
      state,
      index,
      interaction,
      payload.actorId,
      payload.intensity,
      payload.point,
      at,
      environment,
    ),
  };
}

function applyInteraction(
  policy: SurfacePolicy,
  state: WorldState,
  index: number,
  interaction: SurfaceInteraction,
  actorId: ObjectId,
  intensity: number,
  point: { readonly u: number; readonly v: number },
  at: SimTimeMs,
  environment?: EnvironmentPolicy,
): SurfaceInteractedPayload {
  const surfaces = state.surfaces!;
  const zone = policy.zones[index]!;
  const zoneState = surfaces.zones[index]!;
  const values = new Map<string, { value: number; remainder: bigint }>();
  for (const entry of zoneState.channels)
    values.set(
      entry.channel,
      surfaceValueAt(
        declared(policy, entry.channel),
        entry,
        at,
        environment,
        surfaceRainHold(state, environment),
      ),
    );
  const carried = new Map<string, number>();
  const touched: string[] = [];
  const held = (channel: string): number =>
    carried.get(channel) ??
    surfaces.carried.find((c) => c.objectId === actorId && c.channel === channel)?.amount ??
    0;
  for (const effect of interaction.effects) {
    const channel = declared(policy, effect.channel);
    const current = values.get(effect.channel)!;
    const scaled = Math.max(1, Math.floor((effect.amount * intensity) / MAX_INTENSITY));
    if (effect.kind === "add") {
      current.value = Math.min(channel.max, current.value + scaled);
      continue;
    }
    if (!touched.includes(effect.channel)) touched.push(effect.channel);
    if (effect.kind === "pickup") {
      const moved = Math.min(scaled, current.value);
      current.value -= moved;
      carried.set(effect.channel, held(effect.channel) + moved);
    } else {
      const moved = Math.min(scaled, held(effect.channel), channel.max - current.value);
      current.value += moved;
      carried.set(effect.channel, held(effect.channel) - moved);
    }
  }
  const channels = zoneState.channels.map((entry) => {
    const current = values.get(entry.channel)!;
    return {
      channel: entry.channel,
      value: current.value,
      remainder: current.value === 0 ? 0n : current.remainder,
      settledAt: at,
    };
  });
  let mark: SurfaceMark | null = null;
  let folded: SurfaceMark | null = null;
  if (interaction.leavesMark && zone.markCapacity > 0) {
    mark = {
      actorId: actorId,
      interactionId: interaction.id,
      at,
      intensity: intensity,
      point: { u: point.u, v: point.v },
    };
    if (zoneState.marks.length >= zone.markCapacity) folded = zoneState.marks[0]!;
  }
  return {
    actorId,
    zoneId: zone.id,
    interactionId: interaction.id,
    intensity,
    point: { u: point.u, v: point.v },
    channels,
    carried: touched.map((channel) => ({ channel, amount: held(channel) })),
    mark,
    folded,
  };
}

export interface SurfaceTrafficEntry {
  readonly zoneId: string;
  readonly interactionId: string;
  readonly channels: readonly SurfaceChannelState[];
  readonly carried: readonly { readonly channel: string; readonly amount: number }[];
  readonly mark: SurfaceMark | null;
  readonly folded: SurfaceMark | null;
}

const TRAFFIC_POINT = { u: 5000, v: 5000 };

/** What an actor entering `regionId` does to the region's traffic zones, in declaration order. */
export function planSurfaceTraffic(
  policy: SurfacePolicy,
  state: WorldState,
  actorId: ObjectId,
  regionId: string,
  at: SimTimeMs,
  environment?: EnvironmentPolicy,
): readonly SurfaceTrafficEntry[] {
  const entries: SurfaceTrafficEntry[] = [];
  let current = state;
  for (const [index, zone] of policy.zones.entries()) {
    if (
      zone.traffic === undefined ||
      zone.host.kind !== "region" ||
      zone.host.regionId !== regionId
    )
      continue;
    const interaction = policy.interactions.find((candidate) => candidate.id === zone.traffic);
    if (interaction === undefined || current.surfaces === undefined) continue;
    const planned = applyInteraction(
      policy,
      current,
      index,
      interaction,
      actorId,
      MAX_INTENSITY,
      TRAFFIC_POINT,
      at,
      environment,
    );
    entries.push({
      zoneId: planned.zoneId,
      interactionId: planned.interactionId,
      channels: planned.channels,
      carried: planned.carried,
      mark: planned.mark,
      folded: planned.folded,
    });
    current = {
      ...current,
      surfaces: reduceSurfaceEvent(current, {
        type: "surface.interacted",
        simulationTime: at,
        payload: planned,
      }),
    };
  }
  return entries;
}

export function reduceSurfaceTraffic(
  state: WorldState,
  event: {
    readonly simulationTime: SimTimeMs;
    readonly payload: {
      readonly objectId: ObjectId;
      readonly surfaces?: readonly SurfaceTrafficEntry[];
    };
  },
): SurfaceState {
  let current = state;
  for (const entry of event.payload.surfaces ?? [])
    current = {
      ...current,
      surfaces: reduceSurfaceEvent(current, {
        type: "surface.interacted",
        simulationTime: event.simulationTime,
        payload: {
          ...entry,
          actorId: event.payload.objectId,
          intensity: MAX_INTENSITY,
          point: TRAFFIC_POINT,
        },
      }),
    };
  return current.surfaces!;
}

export interface SurfaceSignal {
  readonly channel: string;
  readonly band: string;
  readonly modality: SurfaceModality;
}
export interface SurfaceNotice {
  readonly zoneId: string;
  readonly signals: readonly SurfaceSignal[];
  readonly mark: SurfaceMark | null;
}

/** The standing signals the observer perceives from the zones in `regionId` or hosted by objects inside it. */
export function planSurfaceNotices(
  policy: SurfacePolicy,
  state: WorldState,
  observerId: ObjectId,
  regionId: string,
  at: SimTimeMs,
  environment?: EnvironmentPolicy,
): readonly SurfaceNotice[] {
  const surfaces = state.surfaces;
  const observer = findEntity(state.entities, observerId);
  const senses = policy.senses?.find((entry) => entry.archetypeId === observer?.archetypeId);
  if (surfaces === undefined || observer === undefined || senses === undefined) return [];
  const region = state.spatialRegions?.find((candidate) => candidate.regionId === regionId);
  const hold = surfaceRainHold(state, environment);
  const notices: SurfaceNotice[] = [];
  for (const [index, zone] of policy.zones.entries()) {
    if (zone.host.kind === "region") {
      if (zone.host.regionId !== regionId) continue;
    } else {
      const hostId = zone.host.objectId;
      const host = findEntity(state.entities, hostId);
      if (
        host === undefined ||
        host === observer ||
        (host.lifecycle !== undefined && host.lifecycle.status !== "active") ||
        // A host put inside a container, or standing in another space, is out of sight and scent.
        host.containment?.containerId !== undefined ||
        host.spaceId !== observer.spaceId ||
        region === undefined ||
        region.frameId !== host.pose.frameId ||
        region.frameVersion !== host.pose.frameVersion ||
        !regionContains(region, host.pose.coordinates)
      )
        continue;
    }
    const zoneState = surfaces.zones[index]!;
    const signals: SurfaceSignal[] = [];
    for (const entry of zoneState.channels) {
      const channel = declared(policy, entry.channel);
      const { value } = surfaceValueAt(channel, entry, at, environment, hold);
      const names = surfaceBands(channel, value);
      for (const band of channel.bands) {
        const modality = names.includes(band.name)
          ? band.senses?.find((candidate) => senses.modalities.includes(candidate))
          : undefined;
        if (modality !== undefined)
          signals.push({ channel: channel.id, band: band.name, modality });
      }
    }
    if (signals.length > 0)
      notices.push({ zoneId: zone.id, signals, mark: zoneState.marks.at(-1) ?? null });
  }
  return notices;
}

export function planSurfaceRepair(
  policy: SurfacePolicy,
  state: WorldState,
  payload: Pick<SurfaceRepairPayload, "zoneId" | "reason">,
  at: SimTimeMs,
  environment?: EnvironmentPolicy,
): { ok: true; payload: SurfaceRepairedPayload } | Refusal {
  const index = policy.zones.findIndex((zone) => zone.id === payload.zoneId);
  const zoneState = state.surfaces?.zones[index];
  if (zoneState === undefined) return refuse("payload.zoneId", "surface.zone@1");
  const removed: { channel: string; amount: number }[] = [];
  for (const entry of zoneState.channels) {
    const channel = declared(policy, entry.channel);
    const hold = surfaceRainHold(state, environment);
    const settled = surfaceValueAt(channel, entry, at, environment, hold);
    if (settled.value > 0) removed.push({ channel: entry.channel, amount: settled.value });
  }
  return { ok: true, payload: { zoneId: payload.zoneId, reason: payload.reason, removed } };
}

export function initialSurfaceState(policy: SurfacePolicy, epoch: SimTimeMs): SurfaceState {
  return {
    zones: policy.zones.map((zone) => ({
      zoneId: zone.id,
      channels: zone.channels.map((c) => ({
        channel: c.channel,
        value: c.initial,
        remainder: 0n,
        settledAt: epoch,
      })),
      marks: [],
    })),
    carried: [],
  };
}

export function reduceSurfaceEvent(
  state: WorldState,
  event: { readonly simulationTime: SimTimeMs } & SurfaceEventData,
): SurfaceState {
  const surfaces = state.surfaces;
  if (surfaces === undefined)
    throw new DomainValidationError("event", "the world declares no surfaces");
  if (event.type === "surface.carried-drained")
    return {
      zones: surfaces.zones,
      carried: surfaces.carried.filter((entry) => entry.objectId !== event.payload.actorId),
    };
  const index = surfaces.zones.findIndex((zone) => zone.zoneId === event.payload.zoneId);
  const zone = surfaces.zones[index];
  if (zone === undefined) throw new DomainValidationError("event.zoneId", "unknown surface zone");
  const withZone = (next: SurfaceZoneState, carried = surfaces.carried): SurfaceState => ({
    zones: surfaces.zones.map((candidate, at) => (at === index ? next : candidate)),
    carried,
  });
  switch (event.type) {
    case "surface.band-crossed": {
      const p = event.payload;
      if (!zone.channels.some((entry) => entry.channel === p.channel))
        throw new DomainValidationError("event.channel", "unknown surface channel");
      return withZone({
        ...zone,
        channels: zone.channels.map((entry) =>
          entry.channel === p.channel
            ? { ...entry, value: p.value, remainder: p.remainder, settledAt: event.simulationTime }
            : entry,
        ),
      });
    }
    case "surface.repaired":
      return withZone({
        ...zone,
        channels: zone.channels.map((entry) => ({
          ...entry,
          value: 0,
          remainder: 0n,
          settledAt: event.simulationTime,
        })),
        marks: [],
      });
    case "surface.interacted": {
      const p = event.payload;
      if (
        p.channels.length !== zone.channels.length ||
        p.channels.some((entry, at) => entry.channel !== zone.channels[at]!.channel)
      )
        throw new DomainValidationError("event.channels", "must list the zone channels in order");
      let marks = zone.marks;
      if (p.folded !== null) {
        if (
          marks[0] === undefined ||
          JSON.stringify(marks[0], bigintJson) !== JSON.stringify(p.folded, bigintJson)
        )
          throw new DomainValidationError("event.folded", "must be the oldest mark");
        marks = marks.slice(1);
      }
      if (p.mark !== null) marks = [...marks, p.mark];
      const carried = new Map(
        surfaces.carried.map((entry) => [`${entry.objectId}\u0000${entry.channel}`, entry]),
      );
      for (const entry of p.carried) {
        const key = `${p.actorId}\u0000${entry.channel}`;
        if (entry.amount > 0)
          carried.set(key, { objectId: p.actorId, channel: entry.channel, amount: entry.amount });
        else carried.delete(key);
      }
      return withZone(
        { ...zone, channels: p.channels, marks },
        [...carried.values()].sort(carriedOrder),
      );
    }
  }
}
const bigintJson = (_key: string, value: unknown): unknown =>
  typeof value === "bigint" ? value.toString() : value;

export function surfaceDisagreement(
  policy: WorldBehaviorPolicy,
  state: WorldState,
): string | undefined {
  const surfaces = policy.surfaces;
  if (surfaces === undefined) return state.surfaces === undefined ? undefined : "state.surfaces";
  const current = state.surfaces;
  if (current === undefined || current.zones.length !== surfaces.zones.length)
    return "state.surfaces.zones";
  for (const [i, zone] of surfaces.zones.entries()) {
    const entry = current.zones[i]!;
    const path = `state.surfaces.zones[${i}]`;
    if (entry.zoneId !== zone.id) return `${path}.zoneId`;
    if (entry.channels.length !== zone.channels.length) return `${path}.channels`;
    for (const [j, declaredChannel] of zone.channels.entries()) {
      const channelState = entry.channels[j]!;
      const channel = surfaces.channels.find((c) => c.id === declaredChannel.channel)!;
      const at = `${path}.channels[${j}]`;
      if (channelState.channel !== channel.id) return `${at}.channel`;
      if (channelState.value > channel.max) return `${at}.value`;
      if (
        channelState.remainder !== 0n &&
        (channel.recovery.driver === "none" ||
          channelState.value === 0 ||
          channelState.remainder >=
            channel.recovery.periodMs * (channel.recovery.driver === "rain" ? FULL_RAIN : 1n))
      )
        return `${at}.remainder`;
      if (channelState.settledAt > state.simulationTime) return `${at}.settledAt`;
      const crossing = nextSurfaceCrossing(
        channel,
        channelState,
        policy.environment,
        surfaceRainHold(state, policy.environment),
      );
      if (crossing !== null && crossing <= state.simulationTime) return at;
    }
    if (entry.marks.length > zone.markCapacity) return `${path}.marks`;
    for (const [k, mark] of entry.marks.entries())
      if (mark.at > state.simulationTime || (k > 0 && mark.at < entry.marks[k - 1]!.at))
        return `${path}.marks[${k}]`;
  }
  let previous: SurfaceCarried | undefined;
  for (const [i, entry] of current.carried.entries()) {
    const path = `state.surfaces.carried[${i}]`;
    if (previous !== undefined && carriedOrder(previous, entry) >= 0) return path;
    previous = entry;
    if (!surfaces.channels.some((c) => c.id === entry.channel && c.carried))
      return `${path}.channel`;
    const holder = findEntity(state.entities, entry.objectId);
    if (entry.amount <= 0 || holder === undefined || holder.lifecycle?.status === "dead")
      return path;
  }
  return undefined;
}
