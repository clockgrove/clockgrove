// package-export: *

import { AUDIENCE_INCLUSION_REASONS, type AudienceInclusionReason } from "@clockgrove/contracts";
import {
  findEntity,
  livesKept,
  observerCandidates,
  PERCEIVABLE_EVENT_TYPES,
  placeOf,
  positionAt,
  regionAncestors,
  regionsContaining,
  type SpatialRegion,
  semanticHierarchyIssues,
  shelterMatches,
  WORLD_MAX_THINGS,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalBytes } from "../canonical.js";
import {
  isRefusalSignal,
  type Refusal,
  type RefusalCode,
  RefusalSignal,
  refusal,
} from "../execute/refusal.js";
import { parseSpatialRegionAtBoundary } from "../spatial/boundary.js";
import type { SpatialIndexFactory } from "../spatial/index-port.js";
import { createQuadtreeSpatialIndex } from "../spatial/quadtree.js";
import { declaredActors, installedRules } from "./declarations.js";
import { sha256Hex } from "./sha256.js";

/** Bumped when a supported input's resolution or hash changes. */
export const RESOLVER_VERSION = "clockgrove-audience-resolver@3";

export const PERCEPTION_MODALITIES = Object.freeze([
  "sight",
  "sound",
  "smell",
  "touch",
  "social",
  "system",
  "interpreted",
] as const);
export type PerceptionModality = (typeof PERCEPTION_MODALITIES)[number];

export { PERCEIVABLE_EVENT_TYPES } from "@clockgrove/domain";
export const PERCEPTION_EVENT_VERSION = 1;

/**
 * The state an event is perceived in. Any event can happen while someone else walks, so whoever is
 * walking stands where its walk has brought it by then, not at the pose it set out from.
 */
export function perceptionStateAtEvent(state: WorldState): unknown {
  return {
    ...state,
    entities: state.entities.map((entity) => atTime(entity, state.simulationTime)),
  };
}

function atTime(entity: WorldEntity, time: bigint) {
  return entity.movement?.status !== "active"
    ? entity
    : {
        ...entity,
        pose: { ...entity.pose, coordinates: positionAt(entity.movement.segment, time) },
      };
}

/**
 * Version 2 drops `spaces`: ancestor places come from the state's declared semantic hierarchy.
 * Version 3 adds `attention`, the observers whose attention is elsewhere (Wave 6 RW-0605). A version
 * 2 policy is still read, as one that declares no attention.
 */
export const PERCEPTION_POLICY_VERSION = 3;
const PERCEPTION_POLICY_VERSIONS: readonly number[] = [2, PERCEPTION_POLICY_VERSION];

/** Candidate sources, in reason priority order; each is also the reason code of an inclusion. */
export const CANDIDATE_SOURCES = AUDIENCE_INCLUSION_REASONS;
export type CandidateSource = AudienceInclusionReason;

/** Exclusion rules, each a distinct reason code. */
export const EXCLUSION_CODES = Object.freeze([
  "modality-range",
  "declared-occlusion",
  "inattentive",
  "privacy-excluded",
  "viewer-unsubscribed",
] as const);
export type ExclusionCode = (typeof EXCLUSION_CODES)[number];
/** Detail reduction by access/privacy policy: the observer stays included at reduced detail. */
export const REDUCTION_CODE = "privacy-reduced";

export const PERCEPTION_CHECKS = Object.freeze({
  sourceRevision: "perception.source-revision@1",
  observer: "perception.observer@1",
  space: "perception.space@1",
  region: "perception.region@1",
  resolver: "perception.resolver@1",
} as const);

/** Fixed refusal catalogue: [code, path pattern, check]. Shared with docs/perception.md and the evidence schema. */
export const PERCEPTION_REFUSALS = Object.freeze([
  ["invalid-input", "event | sourceState | policy and the offending field path", undefined],
  [
    "unsupported-input",
    "event.type | event.modality | policy.modalities[i].modality | policy.occlusions[i].modality | policy.attention[i].modality",
    undefined,
  ],
  ["unknown-event-version", "event.version | policy.version", undefined],
  ["revision-conflict", "event.sourceRevision", PERCEPTION_CHECKS.sourceRevision],
  [
    "precondition-failed",
    "event.actorId | event.targetId | policy.subscribers[i].observerId | policy.occlusions | policy.attention | policy.access",
    PERCEPTION_CHECKS.observer,
  ],
  ["precondition-failed", "event.spaceId", PERCEPTION_CHECKS.space],
  ["precondition-failed", "event.regionIds[i]", PERCEPTION_CHECKS.region],
  ["handler-failed", "resolver", PERCEPTION_CHECKS.resolver],
] as const);

export type DetailLevel = "full" | "reduced";
export type ObserverKind = "actor" | "viewer";

export interface AudiencePerception {
  readonly observerId: string;
  readonly eventId: string;
  readonly modality: PerceptionModality;
  readonly detailLevel: DetailLevel;
  readonly hash: string;
}
export interface ClientInterestInput {
  readonly viewerId: string;
  readonly eventId: string;
  readonly sourceRevision: bigint;
  readonly spaceId: string;
  readonly modality: PerceptionModality;
  readonly detailLevel: DetailLevel;
}
export interface AudienceReason {
  /** Listener's room for an impact or sound carried through an exit. */
  readonly heardIn?: string;
  readonly observerId: string;
  readonly observerKind: ObserverKind;
  readonly outcome: "included" | "excluded";
  readonly code: CandidateSource | ExclusionCode;
  /** Every candidate source that named the observer (empty for an unsubscribed viewer). */
  readonly sources: readonly CandidateSource[];
  readonly detailLevel: DetailLevel | "none";
  readonly reduction: typeof REDUCTION_CODE | null;
}
export interface AudienceResolution {
  readonly resolverVersion: string;
  readonly eventId: string;
  readonly sourceRevision: bigint;
  readonly perceptions: readonly AudiencePerception[];
  readonly clientInterest: Readonly<{ inputs: readonly ClientInterestInput[]; hash: string }>;
  readonly reasons: readonly AudienceReason[];
}
export type AudienceOutcome =
  | Readonly<{ ok: true; value: AudienceResolution }>
  | Readonly<{ ok: false; error: Refusal }>;

/** Optional, never hashed and never part of the canonical input (like `spatialIndexFactory`). */
export interface ResolveAudienceOptions {
  readonly spatialIndexFactory?: SpatialIndexFactory;
  /**
   * The rooms a sound reaches from the source room, when governed by a visitor policy: those its
   * open exits lead to, or each room by how many ways out away it is. Each way costs one range unit.
   */
  readonly soundNeighbors?: ReadonlySet<string> | ReadonlyMap<string, number>;
  /** A read-only observer, never an event participant. */
  readonly anchor?: {
    readonly observerId: string;
    readonly spaceId: string;
    readonly pose?: Pose;
  };
  /** Another visitor, listening to the sound the `anchor` makes from its own room's origin. */
  readonly listener?: { readonly observerId: string; readonly spaceId: string };
  /** Between the source room and `soundNeighbors`, the event's own sense crosses in full. */
  readonly openWay?: boolean;
}

type Rec = Record<string, unknown>;
interface Pose {
  readonly frameId: string;
  readonly frameVersion: number;
  readonly coordinates: readonly bigint[];
}
interface Observer {
  readonly id: string;
  readonly spaceId: string;
  readonly pose: Pose;
  readonly containerId: string | undefined;
  readonly active: boolean;
}
interface EventInput {
  readonly eventId: string;
  readonly type: string;
  readonly modality: PerceptionModality;
  readonly sourceRevision: bigint;
  readonly spaceId: string;
  /** Where it happened, when that is not where its actor, or else its target, is. */
  readonly subjectId?: string | undefined;
  readonly actorId: string | null;
  readonly targetId: string | null;
  readonly regionIds: readonly string[];
}
interface WeatherRange {
  readonly modality: PerceptionModality;
  readonly rainIntensity: number;
  readonly range: number;
}
interface PolicyInput {
  readonly weatherRanges: readonly WeatherRange[];
  readonly ranges: ReadonlyMap<string, number>;
  readonly occluded: ReadonlySet<string>;
  readonly inattentive: ReadonlySet<string>;
  readonly access: ReadonlyMap<string, "deny" | "reduce">;
  readonly subscribers: readonly string[];
  readonly viewers: readonly Readonly<{ viewerId: string; subscribed: boolean }>[];
}
interface StateInput {
  readonly revision: bigint;
  readonly observers: readonly Observer[];
  readonly regions: readonly SpatialRegion[];
}

function stop(code: RefusalCode, path: string, check?: string): never {
  throw new RefusalSignal(refusal(code, path, check));
}
const isRecord = (value: unknown): value is Rec => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};
const SAFE_KEY = /^[A-Za-z0-9_$]+$/u;

function exact(
  value: unknown,
  path: string,
  required: readonly string[],
  optional: readonly string[] = [],
): Rec {
  if (!isRecord(value)) return stop("invalid-input", path);
  const own = Reflect.ownKeys(value);
  for (const key of own)
    if (typeof key !== "string" || (!required.includes(key) && !optional.includes(key)))
      stop(
        "invalid-input",
        typeof key === "string" && SAFE_KEY.test(key) ? `${path}.${key}` : path,
      );
  for (const key of required) if (!own.includes(key)) stop("invalid-input", `${path}.${key}`);
  return value;
}
function text(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256)
    return stop("invalid-input", path);
  return value;
}
function nullableText(value: unknown, path: string): string | null {
  return value === null ? null : text(value, path);
}
function list(value: unknown, path: string, limit = 4096): readonly unknown[] {
  if (!Array.isArray(value) || value.length > limit) return stop("invalid-input", path);
  return value;
}
function unique(seen: Set<string>, id: string, path: string): void {
  if (seen.has(id)) stop("invalid-input", path);
  seen.add(id);
}

function parseModality(value: unknown, path: string): PerceptionModality {
  const modality = text(value, path);
  if (!(PERCEPTION_MODALITIES as readonly string[]).includes(modality))
    return stop("unsupported-input", path);
  return modality as PerceptionModality;
}

function parseEvent(value: unknown): EventInput {
  const raw = exact(
    value,
    "event",
    [
      "actorId",
      "eventId",
      "modality",
      "regionIds",
      "sourceRevision",
      "spaceId",
      "targetId",
      "type",
      "version",
    ],
    ["subjectId"],
  );
  const eventId = text(raw.eventId, "event.eventId");
  const type = text(raw.type, "event.type");
  if (typeof raw.version !== "number" || !Number.isSafeInteger(raw.version))
    return stop("invalid-input", "event.version");
  if (!(PERCEIVABLE_EVENT_TYPES as readonly string[]).includes(type))
    return stop("unsupported-input", "event.type");
  if (raw.version !== PERCEPTION_EVENT_VERSION)
    return stop("unknown-event-version", "event.version");
  const modality = parseModality(raw.modality, "event.modality");
  if (typeof raw.sourceRevision !== "bigint" || raw.sourceRevision < 0n)
    return stop("invalid-input", "event.sourceRevision");
  const actorId = nullableText(raw.actorId, "event.actorId");
  const targetId = nullableText(raw.targetId, "event.targetId");
  if (actorId === null && targetId === null) return stop("invalid-input", "event.actorId");
  const seen = new Set<string>();
  const regionIds = list(raw.regionIds, "event.regionIds").map((id, index) => {
    const regionId = text(id, `event.regionIds[${index}]`);
    unique(seen, regionId, `event.regionIds[${index}]`);
    return regionId;
  });
  return {
    eventId,
    type,
    modality,
    sourceRevision: raw.sourceRevision,
    spaceId: text(raw.spaceId, "event.spaceId"),
    subjectId: raw.subjectId === undefined ? undefined : text(raw.subjectId, "event.subjectId"),
    actorId,
    targetId,
    regionIds,
  };
}

const parsed = new WeakMap<object, PolicyInput>();
function parsePolicy(value: unknown): PolicyInput {
  if (!isRecord(value) || !installedRules.has(value)) return decodePolicy(value);
  let policy = parsed.get(value);
  if (!policy) {
    policy = decodePolicy(value);
    parsed.set(value, policy);
  }
  return policy;
}

function decodePolicy(value: unknown): PolicyInput {
  const version = isRecord(value) ? value.version : undefined;
  const raw = exact(
    value,
    "policy",
    [
      "access",
      ...(version === PERCEPTION_POLICY_VERSION ? ["attention"] : []),
      "modalities",
      "occlusions",
      "subscribers",
      "version",
      "viewers",
    ],
    ["weatherRanges"],
  );
  if (typeof raw.version !== "number" || !Number.isSafeInteger(raw.version))
    return stop("invalid-input", "policy.version");
  if (!PERCEPTION_POLICY_VERSIONS.includes(raw.version))
    return stop("unknown-event-version", "policy.version");
  const ranges = new Map<string, number>();
  for (const [index, item] of list(raw.modalities, "policy.modalities").entries()) {
    const at = `policy.modalities[${index}]`;
    const entry = exact(item, at, ["modality", "range"]);
    const modality = parseModality(entry.modality, `${at}.modality`);
    if (
      typeof entry.range !== "number" ||
      !Number.isSafeInteger(entry.range) ||
      entry.range < 0 ||
      Object.is(entry.range, -0)
    )
      return stop("invalid-input", `${at}.range`);
    if (ranges.has(modality)) stop("invalid-input", `${at}.modality`);
    ranges.set(modality, entry.range);
  }
  const weatherRanges: WeatherRange[] = [];
  const weatherModalities = new Set<string>();
  if (raw.weatherRanges !== undefined) {
    const entries = list(raw.weatherRanges, "policy.weatherRanges");
    // One declaration for each weather-sensitive sense bounds policy work independently of actors.
    if (entries.length > 3) stop("invalid-input", "policy.weatherRanges");
    for (const [index, item] of entries.entries()) {
      const at = `policy.weatherRanges[${index}]`;
      const entry = exact(item, at, ["modality", "rainIntensity", "range"]);
      const modality = parseModality(entry.modality, `${at}.modality`);
      if (!["sight", "sound", "smell"].includes(modality)) stop("invalid-input", `${at}.modality`);
      unique(weatherModalities, modality, `${at}.modality`);
      if (
        typeof entry.rainIntensity !== "number" ||
        !Number.isSafeInteger(entry.rainIntensity) ||
        entry.rainIntensity < 1 ||
        entry.rainIntensity > 10000
      )
        stop("invalid-input", `${at}.rainIntensity`);
      const base = ranges.get(modality);
      if (
        base === undefined ||
        typeof entry.range !== "number" ||
        !Number.isSafeInteger(entry.range) ||
        Object.is(entry.range, -0) ||
        entry.range < 0 ||
        entry.range > base
      )
        stop("invalid-input", `${at}.range`);
      weatherRanges.push({ modality, rainIntensity: entry.rainIntensity, range: entry.range });
    }
  }
  const occluded = new Set<string>();
  const occlusionOrder = new Set<string>();
  for (const [index, item] of list(raw.occlusions, "policy.occlusions").entries()) {
    const at = `policy.occlusions[${index}]`;
    const entry = exact(item, at, ["modality", "observerId"]);
    const modality = parseModality(entry.modality, `${at}.modality`);
    const observerId = text(entry.observerId, `${at}.observerId`);
    unique(occlusionOrder, `${observerId}\u0000${modality}`, `${at}.observerId`);
    occluded.add(`${observerId}\u0000${modality}`);
  }
  // Attention (policy version 3): an observer attending elsewhere perceives nothing of the modality.
  const inattentive = new Set<string>();
  const attention = raw.version === PERCEPTION_POLICY_VERSION ? raw.attention : [];
  for (const [index, item] of list(attention, "policy.attention").entries()) {
    const at = `policy.attention[${index}]`;
    const entry = exact(item, at, ["modality", "observerId"]);
    const modality = parseModality(entry.modality, `${at}.modality`);
    const observerId = text(entry.observerId, `${at}.observerId`);
    unique(inattentive, `${observerId}\u0000${modality}`, `${at}.observerId`);
  }
  const access = new Map<string, "deny" | "reduce">();
  for (const [index, item] of list(raw.access, "policy.access").entries()) {
    const at = `policy.access[${index}]`;
    const entry = exact(item, at, ["effect", "observerId"]);
    if (entry.effect !== "deny" && entry.effect !== "reduce")
      return stop("invalid-input", `${at}.effect`);
    const observerId = text(entry.observerId, `${at}.observerId`);
    if (access.has(observerId)) stop("invalid-input", `${at}.observerId`);
    access.set(observerId, entry.effect);
  }
  const subscriberSeen = new Set<string>();
  const subscribers = list(raw.subscribers, "policy.subscribers").map((item, index) => {
    const at = `policy.subscribers[${index}]`;
    const observerId = text(exact(item, at, ["observerId"]).observerId, `${at}.observerId`);
    unique(subscriberSeen, observerId, `${at}.observerId`);
    return observerId;
  });
  const viewerSeen = new Set<string>();
  const viewers = list(raw.viewers, "policy.viewers").map((item, index) => {
    const at = `policy.viewers[${index}]`;
    const entry = exact(item, at, ["subscribed", "viewerId"]);
    if (typeof entry.subscribed !== "boolean") return stop("invalid-input", `${at}.subscribed`);
    const viewerId = text(entry.viewerId, `${at}.viewerId`);
    unique(viewerSeen, viewerId, `${at}.viewerId`);
    return { viewerId, subscribed: entry.subscribed };
  });
  return { ranges, weatherRanges, occluded, inattentive, access, subscribers, viewers };
}

function parsePose(value: unknown, path: string): Pose {
  const raw = isRecord(value) ? value : stop("invalid-input", path);
  const coordinates = raw.coordinates;
  if (
    !Array.isArray(coordinates) ||
    (coordinates.length !== 2 && coordinates.length !== 3) ||
    !coordinates.every((item) => typeof item === "bigint")
  )
    return stop("invalid-input", `${path}.coordinates`);
  if (typeof raw.frameVersion !== "number" || !Number.isSafeInteger(raw.frameVersion))
    return stop("invalid-input", `${path}.frameVersion`);
  return {
    frameId: text(raw.frameId, `${path}.frameId`),
    frameVersion: raw.frameVersion,
    coordinates: coordinates as readonly bigint[],
  };
}

function parseState(value: unknown, entityLimit = WORLD_MAX_THINGS): StateInput {
  if (!isRecord(value)) return stop("invalid-input", "sourceState");
  if (typeof value.revision !== "bigint" || value.revision < 0n)
    return stop("invalid-input", "sourceState.revision");
  const seen = new Set<string>();
  const entities = list(value.entities, "sourceState.entities", entityLimit);
  const observers = entities.map((item, index): Observer => {
    const at = `sourceState.entities[${index}]`;
    if (!isRecord(item)) return stop("invalid-input", at);
    const id = text(item.objectId, `${at}.objectId`);
    unique(seen, id, `${at}.objectId`);
    const containment = item.containment;
    if (containment !== undefined && !isRecord(containment))
      return stop("invalid-input", `${at}.containment`);
    const containerId = containment?.containerId;
    if (containerId !== undefined && typeof containerId !== "string")
      return stop("invalid-input", `${at}.containment.containerId`);
    const lifecycle = item.lifecycle;
    if (lifecycle !== undefined && (!isRecord(lifecycle) || typeof lifecycle.status !== "string"))
      return stop("invalid-input", `${at}.lifecycle`);
    return {
      id,
      spaceId: text(item.spaceId, `${at}.spaceId`),
      pose: parsePose(item.pose, `${at}.pose`),
      containerId,
      active: lifecycle === undefined || lifecycle.status === "active",
    };
  });
  const regions =
    value.spatialRegions === undefined
      ? []
      : list(value.spatialRegions, "sourceState.spatialRegions").map((item, index) => {
          const parsed = parseSpatialRegionAtBoundary(item);
          return parsed.ok
            ? parsed.value
            : stop("invalid-input", `sourceState.spatialRegions[${index}]`);
        });
  // The semantic hierarchy the ancestor places come from must be a valid graph of known regions.
  const issue = semanticHierarchyIssues(regions, undefined, "sourceState.spatialRegions")[0];
  if (issue !== undefined) stop("invalid-input", issue.path);
  return { revision: value.revision, observers, regions };
}

function withinRange(origin: Pose, other: Pose, range: number): boolean {
  if (
    origin.frameId !== other.frameId ||
    origin.frameVersion !== other.frameVersion ||
    origin.coordinates.length !== other.coordinates.length
  )
    return false;
  let squared = 0n;
  for (const [axis, value] of origin.coordinates.entries()) {
    const delta = value - other.coordinates[axis]!;
    squared += delta * delta;
  }
  return squared <= BigInt(range) * BigInt(range);
}

function sensoryRange(policy: PolicyInput, modality: string, rain: number): number | undefined {
  const range = policy.ranges.get(modality);
  if (range === undefined) return undefined;
  const weather = policy.weatherRanges.find((entry) => entry.modality === modality);
  return weather !== undefined && rain >= weather.rainIntensity ? weather.range : range;
}

function localRain(
  rain: number,
  entities: ReadonlyMap<string, WorldEntity>,
  entity: WorldEntity,
  position: readonly bigint[] = entity.pose.coordinates,
): number {
  const shelter = entity.locationId === undefined ? undefined : entities.get(entity.locationId);
  // Clothing protects wetness, not the air carrying a sensory signal.
  const protection =
    shelter !== undefined && shelterMatches(entity, shelter, position)
      ? shelter.shelter!.rainProtection
      : 0;
  return Math.floor((rain * (10000 - protection)) / 10000);
}

function observerExclusion(
  policy: PolicyInput,
  id: string,
  modality: PerceptionModality,
  participant: boolean,
): ExclusionCode | undefined {
  const key = `${id}\u0000${modality}`;
  if (policy.occluded.has(key)) return "declared-occlusion";
  // Inattention never hides one's own action or one done to oneself.
  if (!participant && policy.inattentive.has(key)) return "inattentive";
  if (policy.access.get(id) === "deny") return "privacy-excluded";
  return undefined;
}

/** Standing sounds supply their own reach. Only passive observer exclusions apply here. */
export function passiveSoundListener(value: unknown) {
  const policy = parsePolicy(value);
  return (id: string) => !observerExclusion(policy, id, "sound", false);
}

/** Prepare one observer's full-detail local senses. Event subscriptions never extend passive range. */
export function resourceSenses(
  state: WorldState,
  actor: WorldEntity,
  position: readonly bigint[],
  declaration: NonNullable<WorldBehaviorPolicy["resourcePerception"]>,
): (target: WorldEntity) => boolean {
  if (!declaredActors(declaration).has(actor.objectId)) return () => false;
  let policy: PolicyInput;
  try {
    policy = parsePolicy(declaration.policy);
  } catch (error) {
    if (isRefusalSignal(error)) return () => false;
    throw error;
  }
  if (policy.access.has(actor.objectId)) return () => false;
  const senses = declaration.modalities.filter((modality) => {
    const key = `${actor.objectId}\u0000${modality}`;
    return !policy.occluded.has(key) && !policy.inattentive.has(key);
  });
  const observer = { ...actor.pose, coordinates: position };
  const entities = policy.weatherRanges.some(({ modality }) => senses.includes(modality))
    ? new Map(state.entities.map((entity) => [entity.objectId, entity]))
    : undefined;
  const rain = state.weather.rainIntensity;
  const actorRain = entities ? localRain(rain, entities, actor, position) : 0;
  return (target) => {
    const intensity = entities ? Math.max(actorRain, localRain(rain, entities, target)) : 0;
    return senses.some((modality) => {
      const range = sensoryRange(policy, modality, intensity);
      return range !== undefined && withinRange(target.pose, observer, range);
    });
  };
}

/**
 * Whether the policy keeps `modality` from an actor whatever its range: occluded, attending
 * elsewhere, or without full access.
 */
export function keptFromSense(value: unknown, actorId: string, modality: "sight" | "smell") {
  let policy: PolicyInput;
  try {
    policy = parsePolicy(value);
  } catch (error) {
    if (isRefusalSignal(error)) return true;
    throw error;
  }
  const key = `${actorId}\u0000${modality}`;
  return policy.access.has(actorId) || policy.occluded.has(key) || policy.inattentive.has(key);
}

const compareText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

// Only delivery may discard out-of-range exclusions. The diagnostic API below
// must still explain every candidate in the caller's complete source state.
function deliveryState(
  world: WorldState,
  event: EventInput,
  policy: PolicyInput,
  options: ResolveAudienceOptions,
) {
  const { entities } = world;
  // Unowned lists can change between reads and have no reusable revision index.
  if (!Object.isFrozen(entities)) return perceptionStateAtEvent(world);
  const selected = new Map<string, WorldEntity>();
  const add = (id: string | null | undefined) => {
    if (id == null) return;
    const entity = selected.get(id) ?? findEntity(entities, id);
    if (entity) selected.set(id, entity);
    return entity;
  };
  const addAll = (ids: readonly string[]) => {
    for (const id of ids) add(id);
  };
  const first = (room: string) => add(observerCandidates(entities, { room, first: true })[0]);
  const actor = add(event.actorId);
  const target = add(event.targetId);
  const subject = add(event.subjectId ?? event.actorId ?? event.targetId);
  add(subject?.containment?.containerId);
  if (subject?.spaceId !== event.spaceId) first(event.spaceId);
  const { anchor, listener, soundNeighbors } = options;
  for (const placed of [anchor, listener]) {
    if (!placed) continue;
    add(placed.observerId); // Preserve collision refusals.
    first(placed.spaceId);
  }
  if (anchor || listener) add(entities[0]?.objectId);
  let pose: Pose | undefined = subject && atTime(subject, world.simulationTime).pose;
  if (!pose && anchor) {
    const reference = first(anchor.spaceId) ?? actor ?? target ?? entities[0];
    pose =
      anchor.pose ??
      (reference && { ...reference.pose, coordinates: reference.pose.coordinates.map(() => 0n) });
  }
  const telling = directed(event);
  const range = policy.ranges.get(event.modality);
  if (pose && range !== undefined && !telling) {
    const regions = world.spatialRegions ?? [];
    const place = placeOf(regions, pose.frameId, pose.frameVersion, pose.coordinates);
    const across =
      event.regionIds.length > 0 ||
      (place !== undefined && regionAncestors(regions, place).length > 0);
    addAll(
      observerCandidates(entities, {
        pose,
        radius: BigInt(range),
        ...(!across && { spaceId: event.spaceId }),
      }),
    );
  }
  if (!telling && event.type !== "visitor.sound" && event.type !== "elements.changed")
    addAll(policy.subscribers);
  if (soundNeighbors && carriesSound(event)) {
    const reach = policy.ranges.get("sound") ?? -1;
    for (const room of soundNeighbors.keys()) {
      const cost = soundNeighbors instanceof Map ? soundNeighbors.get(room) : 1;
      if (room !== event.spaceId && cost <= reach) addAll(observerCandidates(entities, { room }));
    }
  }
  if (policy.weatherRanges.length) {
    for (const placed of [anchor, listener])
      if (placed) addAll(observerCandidates(entities, { shelters: placed.spaceId }));
    for (const entity of [...selected.values()]) add(entity.locationId);
  }
  return perceptionStateAtEvent({
    ...world,
    entities: [...selected.values()].sort((a, b) => compareText(a.objectId, b.objectId)),
  });
}

function directed(event: EventInput) {
  return (
    event.type === "social.told" ||
    event.type === "social.taught" ||
    event.type === "order.told" ||
    event.type === "social.lead-offered"
  );
}

function carriesSound(event: EventInput) {
  return (
    !directed(event) &&
    event.type !== "social.demonstrated" &&
    event.type !== "visitor.speech" &&
    event.type !== "confrontation.resolved" &&
    (event.modality === "sound" ||
      (event.modality === "sight" && event.type === "containment.removed"))
  );
}

type Source = { world: WorldState } | { input: unknown };

function resolve(
  event: EventInput,
  source: Source,
  policyValue: unknown,
  options: ResolveAudienceOptions,
): AudienceResolution {
  const delivery = "world" in source ? source.world : undefined;
  let stateValue = "input" in source ? source.input : undefined;
  const complete = delivery ? undefined : parseState(stateValue);
  const installed = delivery && isRecord(policyValue) && installedRules.has(policyValue);
  const rules = parsePolicy(policyValue);
  // Visitor words and handling require presence even for event subscribers.
  const policy =
    installed && (event.type === "visitor.speech" || event.type === "visitor.mobility")
      ? { ...rules, subscribers: [] }
      : rules;
  if (delivery) stateValue = deliveryState(delivery, event, policy, options);
  const state = complete ?? parseState(stateValue, delivery && livesKept(delivery));
  if (event.sourceRevision !== state.revision)
    return stop("revision-conflict", "event.sourceRevision", PERCEPTION_CHECKS.sourceRevision);

  const byId = new Map(state.observers.map((observer) => [observer.id, observer]));
  const anchor = options.anchor;
  // A visitor's sound is made where the anchor stands, and may be heard only from other rooms.
  const visitorSound = event.type === "visitor.sound";
  // A broken exit has a room origin but no object. Like water, it grants no remote subscription.
  const door =
    event.type === "visitor.fastening" &&
    anchor !== undefined &&
    event.targetId === anchor.observerId &&
    event.actorId === null;
  const ambient = event.type === "elements.changed" || door;
  const anchors: readonly NonNullable<ResolveAudienceOptions["anchor"]>[] = [
    ...(anchor ? [anchor] : []),
    ...(options.listener ? [options.listener] : []),
  ];
  for (const placed of anchors) {
    const id = text(placed.observerId, "anchor.observerId");
    if (byId.has(id)) return stop("invalid-input", "anchor.observerId");
    const spaceId = text(placed.spaceId, "anchor.spaceId");
    const reference =
      state.observers.find((entry) => entry.spaceId === spaceId) ??
      byId.get(event.actorId ?? event.targetId ?? "") ??
      (visitorSound || ambient ? state.observers[0] : undefined);
    if (!reference) return stop("invalid-input", "anchor.spaceId");
    const pose =
      placed.pose === undefined
        ? { ...reference.pose, coordinates: reference.pose.coordinates.map(() => 0n) }
        : parsePose(placed.pose, "anchor.pose");
    const observer = { id, spaceId, pose, active: true, containerId: undefined };
    byId.set(id, observer);
  }
  const viewerIds = new Set(policy.viewers.map((viewer) => viewer.viewerId));
  const knownSpaces = new Set<string>(state.observers.map((observer) => observer.spaceId));
  const known = (id: string, path: string, viewers = false): void => {
    if (
      !byId.has(id) &&
      !(viewers && viewerIds.has(id)) &&
      !(delivery && findEntity(delivery.entities, id))
    )
      stop("precondition-failed", path, PERCEPTION_CHECKS.observer);
  };
  if (
    anchor !== undefined &&
    event.type !== "visitor.speech" &&
    !visitorSound &&
    !door &&
    (anchor.observerId === event.actorId || anchor.observerId === event.targetId)
  )
    return stop("invalid-input", "anchor.observerId");
  if (event.actorId !== null) known(event.actorId, "event.actorId");
  if (event.targetId !== null) known(event.targetId, "event.targetId");
  if (event.subjectId !== undefined) known(event.subjectId, "event.subjectId");
  if (!knownSpaces.has(event.spaceId) && !visitorSound && !ambient)
    stop("precondition-failed", "event.spaceId", PERCEPTION_CHECKS.space);
  if (!installed) {
    for (const [index, observerId] of policy.subscribers.entries())
      known(observerId, `policy.subscribers[${index}].observerId`);
    for (const key of policy.occluded)
      known(key.slice(0, key.indexOf("\u0000")), "policy.occlusions", true);
    for (const key of policy.inattentive)
      known(key.slice(0, key.indexOf("\u0000")), "policy.attention");
    for (const id of policy.access.keys()) known(id, "policy.access", true);
  }
  const regionById = new Map(state.regions.map((region) => [region.regionId, region]));
  for (const [index, regionId] of event.regionIds.entries())
    if (!regionById.has(regionId))
      stop("precondition-failed", `event.regionIds[${index}]`, PERCEPTION_CHECKS.region);

  // Candidate sources: only active objects of the source-revision state are ever considered.
  const sources = new Map<string, Set<CandidateSource>>();
  const telling = directed(event);
  const add = (id: string, source: CandidateSource): void => {
    if (byId.get(id)?.active !== true || (telling && id !== event.targetId)) return;
    sources.set(id, (sources.get(id) ?? new Set()).add(source));
  };
  // A listener perceives a statement through its modality, even though it is addressed to them.
  // Neither demonstrations nor visitor speech grant subscribers remote or distance-free access.
  const localStatement = event.type === "social.demonstrated" || event.type === "visitor.speech";
  if (!telling && !localStatement && event.targetId !== null) add(event.targetId, "direct-target");
  if (event.actorId !== null) add(event.actorId, "event-actor");
  const subject = byId.get(event.subjectId ?? event.actorId ?? event.targetId ?? "")!;
  if (subject.containerId !== undefined) add(subject.containerId, "containing-space");
  for (const observer of byId.values())
    if (observer.spaceId === event.spaceId) add(observer.id, "space-contents");
  // Ancestor places (graph 5): observers standing in a place that the declared semantic hierarchy
  // makes an ancestor of the subject's place. A place is where a pose stands (`placeOf`).
  const placeAt = (pose: Pose) =>
    placeOf(state.regions, pose.frameId, pose.frameVersion, pose.coordinates);
  const place = placeAt(subject.pose);
  const ancestors = new Set(place === undefined ? [] : regionAncestors(state.regions, place));
  for (const observer of byId.values()) {
    const at = ancestors.size === 0 ? undefined : placeAt(observer.pose);
    if (at !== undefined && ancestors.has(at)) add(observer.id, "ancestor-space");
  }
  const factory = options.spatialIndexFactory ?? createQuadtreeSpatialIndex;
  const epoch = Number(state.revision);
  for (const regionId of event.regionIds) {
    const region = regionById.get(regionId)!;
    const index = factory(epoch);
    for (const observer of byId.values())
      if (
        observer.active &&
        observer.pose.frameId === region.frameId &&
        observer.pose.frameVersion === region.frameVersion &&
        observer.pose.coordinates.length === (region.shape.kind === "box" ? 3 : 2)
      )
        index.update(epoch, {
          op: "insert",
          binding: { objectId: observer.id as never, pose: observer.pose as never },
        });
    for (const id of index.query(epoch, region)) {
      const observer = byId.get(id);
      if (
        observer !== undefined &&
        regionsContaining(
          state.regions,
          observer.pose.frameId,
          observer.pose.frameVersion,
          observer.pose.coordinates,
        ).includes(regionId)
      )
        add(id, "nearby-peer");
    }
  }
  // Subscribing to a world's events brings no visitor's sound from out of earshot.
  if (!visitorSound && !ambient)
    for (const id of policy.subscribers) add(id, "explicit-subscriber");

  const neighbors = options.soundNeighbors;
  const waysTo = (spaceId: string): number =>
    neighbors instanceof Map ? (neighbors.get(spaceId) ?? 0) : 1;
  const { openWay } = options;
  const audible = neighbors !== undefined && (openWay || carriesSound(event));
  if (audible) {
    for (const observer of byId.values()) {
      if (
        !sources.get(observer.id)?.has("explicit-subscriber") &&
        observer.spaceId !== event.spaceId &&
        neighbors.has(observer.spaceId)
      )
        add(observer.id, "nearby-peer");
    }
  }
  const rainById = new Map<string, number>();
  if (
    policy.weatherRanges.some(
      ({ modality }) => modality === event.modality || (audible && modality === "sound"),
    )
  ) {
    const weatherState = stateValue as WorldState;
    const rain = weatherState.weather?.rainIntensity;
    if (!Number.isInteger(rain) || rain < 0 || rain > 10000)
      return stop("invalid-input", "sourceState.weather.rainIntensity");
    for (const entity of weatherState.entities) {
      const shelter = entity.shelter;
      if (shelter === undefined) continue;
      if (
        !Number.isInteger(shelter.rainProtection) ||
        shelter.rainProtection < 0 ||
        shelter.rainProtection > 10000 ||
        (shelter.coverRadius !== undefined &&
          (typeof shelter.coverRadius !== "bigint" || shelter.coverRadius < 0n))
      )
        return stop("invalid-input", "sourceState.entities.shelter");
    }
    const effectiveRain = (protection = 0) => Math.floor((rain * (10000 - protection)) / 10000);
    for (const { observerId } of anchors) {
      const observer = byId.get(observerId)!;
      const location = { ...observer, objectId: observer.id };
      let protection = 0;
      for (const entity of weatherState.entities) {
        if (shelterMatches(location, entity))
          protection = Math.max(protection, entity.shelter!.rainProtection);
      }
      rainById.set(observer.id, effectiveRain(protection));
    }
    const entities = new Map(weatherState.entities.map((entity) => [entity.objectId, entity]));
    for (const entity of weatherState.entities) {
      rainById.set(entity.objectId, localRain(rain, entities, entity));
    }
  }
  const rainAt = (id: string): number => rainById.get(id) ?? 0;
  const subjectRain = rainAt(subject.id);
  const reasons: AudienceReason[] = [];
  const perceptions: AudiencePerception[] = [];
  const hashOf = (
    observerId: string,
    modality: PerceptionModality,
    detailLevel: DetailLevel,
    code: string,
  ): string =>
    sha256Hex(
      canonicalBytes({
        resolverVersion: RESOLVER_VERSION,
        eventType: event.type,
        eventId: event.eventId,
        sourceRevision: event.sourceRevision,
        observerId,
        modality,
        detailLevel,
        reason: code,
      }),
    );
  for (const id of [...sources.keys()].sort(compareText)) {
    const found = [...sources.get(id)!];
    const named = CANDIDATE_SOURCES.filter((source) => found.includes(source));
    const primary = named[0]!;
    const observer = byId.get(id)!;
    const participant = named.includes("direct-target") || named.includes("event-actor");
    const distanceFree =
      !ambient &&
      named.some(
        (source) =>
          source !== "space-contents" && source !== "nearby-peer" && source !== "ancestor-space",
      );
    const remote =
      neighbors !== undefined &&
      !telling &&
      !localStatement &&
      event.type !== "confrontation.resolved" &&
      !distanceFree &&
      observer.spaceId !== event.spaceId;
    const modality = remote && !openWay ? "sound" : event.modality;
    const exclude = (code: ExclusionCode): void => {
      reasons.push({
        observerId: id,
        observerKind: "actor",
        ...(remote && code === "inattentive" ? { heardIn: observer.spaceId } : {}),
        outcome: "excluded",
        code,
        sources: named,
        detailLevel: "none",
        reduction: null,
      });
    };
    if (!participant) {
      const effectiveRange = sensoryRange(policy, modality, Math.max(subjectRain, rainAt(id)));
      if (effectiveRange === undefined) {
        exclude("modality-range");
        continue;
      }
      // Poses in different rooms can have incomparable frames. One exit costs one range unit.
      if (
        remote
          ? !audible ||
            !neighbors.has(observer.spaceId) ||
            effectiveRange < waysTo(observer.spaceId)
          : ((localStatement || ambient) && observer.spaceId !== event.spaceId) ||
            ((telling || localStatement || !distanceFree) &&
              !withinRange(subject.pose, observer.pose, effectiveRange))
      ) {
        exclude("modality-range");
        continue;
      }
    }
    const exclusion = observerExclusion(policy, id, modality, participant);
    if (exclusion) {
      exclude(exclusion);
      continue;
    }
    const effect = policy.access.get(id);
    const detailLevel: DetailLevel =
      (remote && !openWay) || effect === "reduce" ? "reduced" : "full";
    reasons.push({
      observerId: id,
      observerKind: "actor",
      ...(remote ? { heardIn: observer.spaceId } : {}),
      outcome: "included",
      code: primary,
      sources: named,
      detailLevel,
      reduction: effect === "reduce" ? REDUCTION_CODE : null,
    });
    perceptions.push({
      observerId: id,
      eventId: event.eventId,
      modality,
      detailLevel,
      hash: hashOf(id, modality, detailLevel, primary),
    });
  }
  // Viewers never become world observers: they only yield client-interest inputs, and only when subscribed.
  const inputs: ClientInterestInput[] = [];
  for (const viewer of telling ? [] : policy.viewers) {
    const id = viewer.viewerId;
    const base = { observerId: id, observerKind: "viewer" as const };
    if (!viewer.subscribed) {
      reasons.push({
        ...base,
        outcome: "excluded",
        code: "viewer-unsubscribed",
        sources: [],
        detailLevel: "none",
        reduction: null,
      });
      continue;
    }
    const effect = policy.access.get(id);
    if (effect === "deny") {
      reasons.push({
        ...base,
        outcome: "excluded",
        code: "privacy-excluded",
        sources: ["explicit-subscriber"],
        detailLevel: "none",
        reduction: null,
      });
      continue;
    }
    const detailLevel: DetailLevel = effect === "reduce" ? "reduced" : "full";
    reasons.push({
      ...base,
      outcome: "included",
      code: "explicit-subscriber",
      sources: ["explicit-subscriber"],
      detailLevel,
      reduction: effect === "reduce" ? REDUCTION_CODE : null,
    });
    inputs.push({
      viewerId: id,
      eventId: event.eventId,
      sourceRevision: event.sourceRevision,
      spaceId: event.spaceId,
      modality: event.modality,
      detailLevel,
    });
  }
  reasons.sort(
    (left, right) =>
      compareText(left.observerId, right.observerId) ||
      compareText(left.observerKind, right.observerKind),
  );
  perceptions.sort((left, right) => compareText(left.observerId, right.observerId));
  inputs.sort((left, right) => compareText(left.viewerId, right.viewerId));
  return {
    resolverVersion: RESOLVER_VERSION,
    eventId: event.eventId,
    sourceRevision: event.sourceRevision,
    perceptions,
    clientInterest: {
      inputs,
      hash: sha256Hex(canonicalBytes({ resolverVersion: RESOLVER_VERSION, inputs })),
    },
    reasons,
  };
}

/** Ambient sources grant no participant or subscription privilege. Water is at the room origin. */
export function resolveElementAudience(
  state: WorldState,
  policy: Readonly<Record<string, unknown>>,
  spaceId: string,
  subjectId: string | undefined,
  modality: "sight" | "smell" | "sound",
  options: Pick<ResolveAudienceOptions, "listener" | "openWay" | "soundNeighbors">,
): readonly AudienceReason[] {
  const origin = subjectId ?? "scene:water-origin";
  try {
    return resolve(
      {
        type: "elements.changed",
        eventId: "elements.changed",
        sourceRevision: state.revision,
        actorId: null,
        targetId: null,
        subjectId: origin,
        spaceId,
        modality,
        regionIds: [],
      },
      { world: state },
      policy,
      {
        ...options,
        ...(subjectId === undefined && { anchor: { observerId: origin, spaceId } }),
      },
    ).reasons.filter(
      (reason) =>
        reason.observerKind === "actor" &&
        reason.observerId !== origin &&
        reason.outcome === "included",
    );
  } catch (error) {
    if (isRefusalSignal(error)) return [];
    throw error;
  }
}

/** The detail at the visitor's own position can differ from that at the object used. */
export function visitorSight(
  state: WorldState,
  spaceId: string,
  personaId: string,
  policy: Readonly<Record<string, unknown>>,
) {
  const actorId = `scene:${personaId}`;
  return new Map(
    visitorAudience("visitor.speech", state, spaceId, actorId, "sight", policy, {
      anchor: { observerId: actorId, spaceId },
    }).map((one) => [one.observerId, one.detailLevel]),
  );
}

/** Visitor anchors speak from the same room origin used when they listen. */
export function resolveVisitorSpeechAudience(
  state: WorldState,
  spaceId: string,
  speakerPersonaId: string,
  modality: "sound" | "sight",
  policy: Readonly<Record<string, unknown>>,
  listener?: ResolveAudienceOptions["listener"],
): ReadonlySet<string> {
  return speechAudience(
    state,
    spaceId,
    `scene:${speakerPersonaId}`,
    modality,
    policy,
    true,
    listener,
  );
}

/** Who hears a resident in full when it says something aloud from where it stands. */
export function resolveResidentSpeechAudience(
  state: WorldState,
  spaceId: string,
  speakerActorId: string,
  policy: Readonly<Record<string, unknown>>,
  listener?: ResolveAudienceOptions["listener"],
): ReadonlySet<string> {
  return speechAudience(state, spaceId, speakerActorId, "sound", policy, false, listener);
}

function speechAudience(
  state: WorldState,
  spaceId: string,
  actorId: string,
  modality: "sound" | "sight",
  policy: Readonly<Record<string, unknown>>,
  anchored: boolean,
  listener?: ResolveAudienceOptions["listener"],
): ReadonlySet<string> {
  const heard = visitorAudience("visitor.speech", state, spaceId, actorId, modality, policy, {
    ...(listener && { listener }),
    ...(anchored && { anchor: { observerId: actorId, spaceId } }),
  });
  return new Set(
    heard.filter(({ detailLevel }) => detailLevel === "full").map(({ observerId }) => observerId),
  );
}

/** Who hears a sound a visitor makes: in full where they stand, faintly in each room it reaches. */
export function resolveVisitorSoundAudience(
  state: WorldState,
  spaceId: string,
  personaId: string,
  reach: ReadonlyMap<string, number>,
  policy: Readonly<Record<string, unknown>>,
  /** Another visitor who may hear it too, by the same rules. */
  listener?: ResolveAudienceOptions["listener"],
): readonly AudiencePerception[] {
  const observerId = `scene:${personaId}`;
  return visitorAudience("visitor.sound", state, spaceId, observerId, "sound", policy, {
    anchor: { observerId, spaceId },
    soundNeighbors: reach,
    ...(listener && { listener }),
  });
}

function visitorAudience(
  type: "visitor.speech" | "visitor.sound",
  state: WorldState,
  spaceId: string,
  actorId: string,
  modality: "sound" | "sight",
  policy: Readonly<Record<string, unknown>>,
  options: ResolveAudienceOptions,
): readonly AudiencePerception[] {
  const event = {
    type,
    eventId: type,
    sourceRevision: state.revision,
    actorId,
    targetId: null,
    spaceId,
    modality,
    regionIds: [],
  };
  try {
    return resolve(event, { world: state }, policy, options).perceptions.filter(
      ({ observerId }) => observerId !== actorId,
    );
  } catch (error) {
    if (isRefusalSignal(error)) return [];
    throw error;
  }
}

/**
 * Pure, synchronous and total: a committed semantic event plus the state at its source revision becomes
 * private actor perceptions, client-interest inputs and one reason per candidate observer. Failures are
 * returned as frozen `{ code, path, check? }` refusals; nothing is thrown.
 */
export function resolveAudience(
  event: unknown,
  sourceState: unknown,
  policy: unknown,
  options: ResolveAudienceOptions = {},
): AudienceOutcome {
  return outcome(event, { input: sourceState }, policy, options);
}

/** Included and inattentive observers for delivery in a canonical world. */
export function resolveDelivery(
  event: unknown,
  world: WorldState,
  policy: unknown,
  options: ResolveAudienceOptions = {},
): AudienceOutcome {
  return outcome(event, { world }, policy, options);
}

function outcome(
  event: unknown,
  source: Source,
  policy: unknown,
  options: ResolveAudienceOptions,
): AudienceOutcome {
  try {
    return Object.freeze({
      ok: true,
      value: deepFreeze(resolve(parseEvent(event), source, policy, options)),
    });
  } catch (error) {
    try {
      if (isRefusalSignal(error)) return Object.freeze({ ok: false, error: error.refusal });
    } catch {
      // fall through to the generic refusal
    }
    return Object.freeze({
      ok: false,
      error: refusal("handler-failed", "resolver", PERCEPTION_CHECKS.resolver),
    });
  }
}
