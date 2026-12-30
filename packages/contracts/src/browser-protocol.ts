import { type AnswerGrounding, decodeAnswerGrounding } from "./answer-grounding.js";
import { MAX_ID_OCTETS } from "./bounded-id.js";
import type { VoiceMode } from "./conversations.js";
import type {
  ActionId,
  AuthorityDecisionId,
  CommandId,
  CorrelationId,
  EventId,
  ObjectId,
  SpaceId,
  SpatialFrameId,
  TenantId,
  TimelineId,
  WorldId,
} from "./ids.js";
import { decodeOpaqueId } from "./ids.js";
import { decimalFieldForWire, decodeFeedSummary, type FeedSummary } from "./scene-interactions.js";
import {
  validateBrowserScope,
  validateDiagnosticSceneProjection,
  validateLivingEntity,
  validateLivingFrame,
  validateLivingPose,
  validateLivingScene,
  validateLivingWeather,
  validateObservationRequest,
  validateProjectionMessage,
  validateWorldDirectory,
  validateWorldDirectoryRequest,
  validateWorldModeState,
  validateWorldReadiness,
  validateWorldStatus,
} from "./scene-wire.generated.js";
import { decodeSceneWire } from "./scene-wire.js";
import { metresPerUnit, SPATIAL_UNIT_NAMES } from "./spatial-units.js";
import {
  array,
  bigintValue,
  ContractDecodeError,
  exactKeys,
  literal,
  literalVersion,
  nonNegativeInteger,
  record,
  string,
} from "./validation.js";

export interface BrowserScope {
  readonly tenantId: TenantId;
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly spaceId: SpaceId;
}
/** Public intent only: authority is resolved by the server. Decimal epochs are JSON safe. */
export interface RuntimeNoOpRequest extends BrowserScope {
  readonly commandId: CommandId;
  readonly actionId: ActionId;
  readonly eventId: EventId;
  readonly authorityDecisionId: AuthorityDecisionId;
  readonly routingEpoch: string;
  readonly authorityEpoch: string;
  readonly expectedProjectionRevision: string;
  readonly issuedAt: string;
}
export function decodeRuntimeNoOpRequest(value: unknown): RuntimeNoOpRequest {
  const v = record(value, "request");
  exactKeys(
    v,
    [
      "tenantId",
      "worldId",
      "timelineId",
      "spaceId",
      "commandId",
      "actionId",
      "eventId",
      "authorityDecisionId",
      "routingEpoch",
      "authorityEpoch",
      "expectedProjectionRevision",
      "issuedAt",
    ],
    [],
    "request",
  );
  function decimal(value: unknown, field: string): string {
    const result = string(value, field);
    if (!/^(?:0|[1-9][0-9]*)$/u.test(result))
      throw new TypeError(`${field} must be a non-negative decimal string`);
    return result;
  }
  return {
    ...decodeBrowserScope({
      tenantId: v.tenantId,
      worldId: v.worldId,
      timelineId: v.timelineId,
      spaceId: v.spaceId,
    }),
    commandId: decodeOpaqueId(v.commandId, "CommandId"),
    actionId: decodeOpaqueId(v.actionId, "ActionId"),
    eventId: decodeOpaqueId(v.eventId, "EventId"),
    authorityDecisionId: decodeOpaqueId(v.authorityDecisionId, "AuthorityDecisionId"),
    routingEpoch: decimal(v.routingEpoch, "routingEpoch"),
    authorityEpoch: decimal(v.authorityEpoch, "authorityEpoch"),
    expectedProjectionRevision: decimal(v.expectedProjectionRevision, "expectedProjectionRevision"),
    issuedAt: string(v.issuedAt, "issuedAt"),
  };
}
export interface RuntimeNoOpResponse {
  readonly accepted: true;
  readonly correlationId: CorrelationId;
  readonly disposition: "rehydrated" | "reconciled" | "unchanged";
}
export function decodeRuntimeNoOpResponse(value: unknown): RuntimeNoOpResponse {
  const v = record(value, "response");
  exactKeys(v, ["accepted", "correlationId", "disposition"], [], "response");
  if (
    v.accepted !== true ||
    !["rehydrated", "reconciled", "unchanged"].includes(String(v.disposition))
  )
    throw new TypeError("invalid no-op response");
  return {
    accepted: true,
    correlationId: decodeOpaqueId(v.correlationId, "CorrelationId"),
    disposition: v.disposition as RuntimeNoOpResponse["disposition"],
  };
}
/** Closed public scene vocabulary. No arbitrary payload or authority-bearing context. */
export interface SceneEntity {
  readonly id: string;
  readonly label: string;
  readonly description: string;
}
export interface DiagnosticSceneProjection extends BrowserScope {
  readonly version: 1;
  readonly privacyClass: "public_scene";
  readonly revision: number;
  readonly title: string;
  readonly entities: readonly SceneEntity[];
}
export interface ProjectionConnect extends BrowserScope {
  readonly version: 1;
  readonly type: "connect";
  readonly correlationId: CorrelationId;
  readonly resumeRevision: number | null;
}
export type ProjectionMessage =
  | {
      readonly version: 1;
      readonly type: "snapshot";
      readonly correlationId: CorrelationId;
      readonly scene: DiagnosticSceneProjection;
    }
  | {
      readonly version: 1;
      readonly type: "patch";
      readonly correlationId: CorrelationId;
      readonly scope: BrowserScope;
      readonly fromRevision: number;
      readonly revision: number;
      readonly entities: readonly SceneEntity[];
    }
  | { readonly version: 1; readonly type: "unavailable"; readonly correlationId: CorrelationId };
/** The observer world directory read names no scope: the authenticated principal is its key. */
export interface WorldDirectoryRequest {
  readonly version: 1;
}
/** One observable scope with its world and space labels. */
export interface WorldDirectoryEntry extends BrowserScope {
  readonly worldLabel: string;
  readonly spaceLabel: string;
}
export interface WorldDirectory {
  readonly version: 1;
  readonly entries: readonly WorldDirectoryEntry[];
}
function parseWorldDirectoryRequest(value: unknown): WorldDirectoryRequest {
  const v = record(value, "directoryRequest");
  exactKeys(v, ["version"], [], "directoryRequest");
  literalVersion(v.version, 1, "directoryRequest.version");
  return { version: 1 };
}
function parseWorldDirectory(value: unknown): WorldDirectory {
  const v = record(value, "directory");
  exactKeys(v, ["version", "entries"], [], "directory");
  literalVersion(v.version, 1, "directory.version");
  const entries = array(v.entries, "directory.entries", (item, path) => {
    const e = record(item, path);
    exactKeys(
      e,
      ["tenantId", "worldId", "timelineId", "spaceId", "worldLabel", "spaceLabel"],
      [],
      path,
    );
    return {
      ...decodeBrowserScope({
        tenantId: e.tenantId,
        worldId: e.worldId,
        timelineId: e.timelineId,
        spaceId: e.spaceId,
      }),
      worldLabel: string(e.worldLabel, `${path}.worldLabel`),
      spaceLabel: string(e.spaceLabel, `${path}.spaceLabel`),
    };
  });
  // Each space of a world appears once: the directory lists only live timelines (issue 671).
  const spaces = entries.map((e) => JSON.stringify([e.tenantId, e.worldId, e.spaceId]));
  if (new Set(spaces).size !== spaces.length)
    throw new ContractDecodeError("directory.entries", "duplicate space");
  return { version: 1, entries };
}
/** A world's arrival readiness for an observer (`POST /v1/runtime/world-readiness`). */
export type WorldReadiness =
  | { readonly version: 1; readonly readiness: "ready" }
  | { readonly error: "world_not_ready"; readonly readiness: "provisioning" | "failed" };
function parseWorldReadiness(value: unknown): WorldReadiness {
  const v = record(value, "readiness");
  if ("error" in v) {
    exactKeys(v, ["error", "readiness"], [], "readiness");
    if (
      v.error !== "world_not_ready" ||
      (v.readiness !== "provisioning" && v.readiness !== "failed")
    )
      throw new ContractDecodeError("readiness", "unsupported readiness refusal");
    return { error: "world_not_ready", readiness: v.readiness };
  }
  exactKeys(v, ["version", "readiness"], [], "readiness");
  literalVersion(v.version, 1, "readiness.version");
  if (v.readiness !== "ready")
    throw new ContractDecodeError("readiness.readiness", "expected ready");
  return { version: 1, readiness: "ready" };
}
function parseBrowserScope(value: unknown): BrowserScope {
  const v = record(value, "scope");
  exactKeys(v, ["tenantId", "worldId", "timelineId", "spaceId"], [], "scope");
  return {
    tenantId: decodeOpaqueId(v.tenantId, "TenantId"),
    worldId: decodeOpaqueId(v.worldId, "WorldId"),
    timelineId: decodeOpaqueId(v.timelineId, "TimelineId"),
    spaceId: decodeOpaqueId(v.spaceId, "SpaceId"),
  };
}
function decodeEntity(value: unknown): SceneEntity {
  const v = record(value, "entity");
  exactKeys(v, ["id", "label", "description"], [], "entity");
  return {
    id: string(v.id, "id"),
    label: string(v.label, "label"),
    description: string(v.description, "description"),
  };
}
function parseDiagnosticSceneProjection(value: unknown): DiagnosticSceneProjection {
  const v = record(value, "scene");
  exactKeys(
    v,
    [
      "tenantId",
      "worldId",
      "timelineId",
      "spaceId",
      "version",
      "privacyClass",
      "revision",
      "title",
      "entities",
    ],
    [],
    "scene",
  );
  literalVersion(v.version, 1, "version");
  if (v.privacyClass !== "public_scene") throw new TypeError("scene must be public");
  return {
    ...decodeBrowserScope({
      tenantId: v.tenantId,
      worldId: v.worldId,
      timelineId: v.timelineId,
      spaceId: v.spaceId,
    }),
    version: 1,
    privacyClass: "public_scene",
    revision: nonNegativeInteger(v.revision, "revision"),
    title: string(v.title, "title"),
    entities: array(v.entities, "entities", decodeEntity),
  };
}
function parseProjectionMessage(value: unknown): ProjectionMessage {
  const v = record(value, "message");
  literalVersion(v.version, 1, "version");
  const correlationId = decodeOpaqueId(v.correlationId, "CorrelationId");
  const common = ["version", "type", "correlationId"];
  if (v.type === "snapshot") {
    exactKeys(v, [...common, "scene"], [], "message");
    return {
      version: 1,
      type: "snapshot",
      correlationId,
      scene: decodeDiagnosticSceneProjection(v.scene),
    };
  }
  if (v.type === "patch") {
    exactKeys(v, [...common, "scope", "fromRevision", "revision", "entities"], [], "message");
    const fromRevision = nonNegativeInteger(v.fromRevision, "fromRevision");
    const revision = nonNegativeInteger(v.revision, "revision");
    if (revision <= fromRevision) throw new TypeError("patch must advance revision");
    return {
      version: 1,
      type: "patch",
      correlationId,
      scope: decodeBrowserScope(v.scope),
      fromRevision,
      revision,
      entities: array(v.entities, "entities", decodeEntity),
    };
  }
  exactKeys(v, common, [], "message");
  if (v.type !== "unavailable") throw new TypeError("unknown projection message");
  return { version: 1, type: "unavailable", correlationId };
}

/** HTTP observation has its own version; diagnostic socket messages remain unchanged. */
export interface ObservationRequest extends BrowserScope {
  readonly version: 1;
}
export interface LivingEnvironment {
  readonly phase: string;
  readonly lightBand: string;
  readonly temperatureBand: string;
  readonly dayLengthMs: string;
  readonly timeOfDayMs: string;
}
export interface LivingWeather {
  readonly rainIntensity: number;
  readonly environment?: LivingEnvironment;
}
export interface LivingUnit {
  readonly name: string;
  readonly fractionalDigits: number;
}
export interface LivingAxis {
  readonly name: string;
  readonly positiveDirection: string;
}
export interface LivingAxes {
  readonly axes: readonly LivingAxis[];
}
export interface LivingGravity {
  readonly kind: "constant-vector";
  readonly vector: readonly string[];
}
export interface LivingTransform {
  readonly version: number;
  readonly translation: readonly string[];
  readonly basis: readonly (readonly string[])[];
}
export interface LivingSpatialFrame {
  readonly frameId: SpatialFrameId;
  readonly version: number;
  readonly dimensions: 2 | 3;
  readonly unit: LivingUnit;
  readonly axes: LivingAxes;
  readonly origin: readonly string[];
  readonly gravity: LivingGravity;
  readonly parentFrameId?: SpatialFrameId;
  readonly parentTransform?: LivingTransform;
}
export interface LivingPose {
  readonly frameId: SpatialFrameId;
  readonly frameVersion: number;
  readonly coordinates: readonly string[];
}
export interface PlaceholderPresentation {
  readonly kind: "placeholder";
  readonly label: string;
}
export interface LivingEntity {
  readonly objectId: ObjectId;
  readonly archetypeId: string;
  readonly pose: LivingPose;
  readonly physics?: {
    readonly movable: boolean;
    readonly mass: number;
    readonly material: string;
    readonly shape: "box" | "sphere" | "capsule";
    readonly breakable: boolean;
    readonly friction: number;
    readonly restitution: number;
  };
  readonly presentation: PlaceholderPresentation;
}
export interface LivingScene extends BrowserScope {
  readonly version: 1;
  readonly privacyClass: "public_scene";
  readonly revision: string;
  readonly simulationTime: string;
  readonly weather: LivingWeather;
  readonly frames: readonly LivingSpatialFrame[];
  readonly entities: readonly LivingEntity[];
}

function parseObservationRequest(value: unknown): ObservationRequest {
  const v = record(value, "observation");
  exactKeys(v, ["version", "tenantId", "worldId", "timelineId", "spaceId"], [], "observation");
  literalVersion(v.version, 1, "observation.version");
  return {
    version: 1,
    ...decodeBrowserScope({
      tenantId: v.tenantId,
      worldId: v.worldId,
      timelineId: v.timelineId,
      spaceId: v.spaceId,
    }),
  };
}
function observationDecimal(value: unknown, path: string): string {
  const text = string(value, path);
  if (bigintValue(text, path).toString() !== text)
    throw new ContractDecodeError(path, "expected a canonical decimal string");
  return text;
}
function observationUnsigned(value: unknown, path: string): string {
  const text = observationDecimal(value, path);
  if (text.startsWith("-"))
    throw new ContractDecodeError(path, "expected a non-negative decimal string");
  return text;
}
function observationPositive(value: unknown, path: string): number {
  const result = nonNegativeInteger(value, path);
  if (result === 0) throw new ContractDecodeError(path, "expected a positive integer");
  return result;
}
function spatialUnitName(value: unknown, path: string): string {
  const name = string(value, path);
  if (metresPerUnit(name) === undefined)
    throw new ContractDecodeError(
      path,
      `must be a unit the engine knows: ${SPATIAL_UNIT_NAMES.join(", ")}`,
    );
  return name;
}
function observationVector(value: unknown, path: string): readonly string[] {
  return array(value, path, observationDecimal);
}
function parseLivingFrame(value: unknown, path: string): LivingSpatialFrame {
  const v = record(value, path);
  exactKeys(
    v,
    ["frameId", "version", "dimensions", "unit", "axes", "origin", "gravity"],
    ["parentFrameId", "parentTransform"],
    path,
  );
  const dimensions = v.dimensions;
  if (dimensions !== 2 && dimensions !== 3)
    throw new ContractDecodeError(path, "expected two or three dimensions");
  const unit = record(v.unit, `${path}.unit`);
  exactKeys(unit, ["name", "fractionalDigits"], [], `${path}.unit`);
  const fractionalDigits = nonNegativeInteger(
    unit.fractionalDigits,
    `${path}.unit.fractionalDigits`,
  );
  // The canonical domain spatial encoding limits fixed-point scale to eighteen digits.
  if (fractionalDigits > 18)
    throw new ContractDecodeError(`${path}.unit.fractionalDigits`, "scale exceeds eighteen");
  const axes = record(v.axes, `${path}.axes`);
  exactKeys(axes, ["axes"], [], `${path}.axes`);
  const decodedAxes = array(axes.axes, `${path}.axes.axes`, (value, path) => {
    const axis = record(value, path);
    exactKeys(axis, ["name", "positiveDirection"], [], path);
    return {
      name: string(axis.name, `${path}.name`),
      positiveDirection: string(axis.positiveDirection, `${path}.positiveDirection`),
    };
  });
  const gravity = record(v.gravity, `${path}.gravity`);
  exactKeys(gravity, ["kind", "vector"], [], `${path}.gravity`);
  if (gravity.kind !== "constant-vector")
    throw new ContractDecodeError(`${path}.gravity.kind`, "unknown gravity");
  const origin = observationVector(v.origin, `${path}.origin`);
  const vector = observationVector(gravity.vector, `${path}.gravity.vector`);
  if (
    origin.length !== dimensions ||
    vector.length !== dimensions ||
    decodedAxes.length !== dimensions ||
    new Set(decodedAxes.map((axis) => axis.name)).size !== dimensions
  )
    throw new ContractDecodeError(path, "inconsistent frame dimensions or axes");
  const frameId = decodeOpaqueId(v.frameId, "SpatialFrameId");
  const frame: LivingSpatialFrame = {
    frameId,
    version: observationPositive(v.version, `${path}.version`),
    dimensions,
    unit: { name: spatialUnitName(unit.name, `${path}.unit.name`), fractionalDigits },
    axes: { axes: decodedAxes },
    origin,
    gravity: { kind: "constant-vector", vector },
  };
  if ((v.parentFrameId === undefined) !== (v.parentTransform === undefined))
    throw new ContractDecodeError(path, "parent frame and transform must be paired");
  if (v.parentFrameId === undefined) return frame;
  const parentFrameId = decodeOpaqueId(v.parentFrameId, "SpatialFrameId");
  if (parentFrameId === frameId) throw new ContractDecodeError(path, "frame cannot parent itself");
  const transform = record(v.parentTransform, `${path}.parentTransform`);
  exactKeys(transform, ["version", "translation", "basis"], [], `${path}.parentTransform`);
  const translation = observationVector(
    transform.translation,
    `${path}.parentTransform.translation`,
  );
  const basis = array(transform.basis, `${path}.parentTransform.basis`, observationVector);
  if (
    translation.length !== dimensions ||
    basis.length !== dimensions ||
    basis.some((row) => row.length !== dimensions)
  )
    throw new ContractDecodeError(path, "inconsistent transform dimensions");
  return {
    ...frame,
    parentFrameId,
    parentTransform: {
      version: observationPositive(transform.version, `${path}.parentTransform.version`),
      translation,
      basis,
    },
  };
}
function parseLivingPose(value: unknown, path: string): LivingPose {
  const pose = record(value, path);
  exactKeys(pose, ["frameId", "frameVersion", "coordinates"], [], path);
  return {
    frameId: decodeOpaqueId(pose.frameId, "SpatialFrameId"),
    frameVersion: observationPositive(pose.frameVersion, `${path}.frameVersion`),
    coordinates: observationVector(pose.coordinates, `${path}.coordinates`),
  };
}
function parsePhysics(value: unknown, path: string): NonNullable<LivingEntity["physics"]> {
  const v = record(value, path);
  exactKeys(
    v,
    ["movable", "mass", "material", "shape", "breakable", "friction", "restitution"],
    [],
    path,
  );
  if (typeof v.movable !== "boolean")
    throw new ContractDecodeError(`${path}.movable`, "expected a boolean");
  if (typeof v.breakable !== "boolean")
    throw new ContractDecodeError(`${path}.breakable`, "expected a boolean");
  const material = string(v.material, `${path}.material`);
  // The component catalogue bounds names in UTF-16 code units, JSON Schema counts code points.
  if (material.length > 512 || material.trim() !== material)
    throw new ContractDecodeError(`${path}.material`, "invalid material name");
  return {
    movable: v.movable,
    mass: observationPositive(v.mass, `${path}.mass`),
    material,
    shape: literal(v.shape, ["box", "sphere", "capsule"], `${path}.shape`),
    breakable: v.breakable,
    friction: boundedNumber(v.friction, 2, `${path}.friction`),
    restitution: boundedNumber(v.restitution, 1, `${path}.restitution`),
  };
}
function boundedNumber(value: unknown, max: number, path: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max)
    throw new ContractDecodeError(path, `expected a number from 0 to ${max}`);
  return value;
}
function parseLivingEntity(value: unknown, path: string): LivingEntity {
  const v = record(value, path);
  exactKeys(v, ["objectId", "archetypeId", "pose", "presentation"], ["physics"], path);
  const pose = decodeLivingPose(v.pose, `${path}.pose`);
  const presentation = record(v.presentation, `${path}.presentation`);
  exactKeys(presentation, ["kind", "label"], [], `${path}.presentation`);
  if (presentation.kind !== "placeholder")
    throw new ContractDecodeError(path, "unknown presentation binding");
  return {
    objectId: decodeOpaqueId(v.objectId, "ObjectId"),
    archetypeId: string(v.archetypeId, `${path}.archetypeId`),
    pose,
    ...(v.physics === undefined ? {} : { physics: parsePhysics(v.physics, `${path}.physics`) }),
    presentation: {
      kind: "placeholder",
      label: string(presentation.label, `${path}.presentation.label`),
    },
  };
}
function parseLivingWeather(value: unknown, path = "weather"): LivingWeather {
  const weather = record(value, path);
  exactKeys(weather, ["rainIntensity"], ["environment"], path);
  const rainIntensity = nonNegativeInteger(weather.rainIntensity, `${path}.rainIntensity`);
  // Canonical weather uses basis points from zero through 10000 (domain world contract).
  if (rainIntensity > 10_000)
    throw new ContractDecodeError(`${path}.rainIntensity`, "exceeds basis-point range");
  if (weather.environment === undefined) return { rainIntensity };
  const at = `${path}.environment`;
  const env = record(weather.environment, at);
  exactKeys(env, ["phase", "lightBand", "temperatureBand", "dayLengthMs", "timeOfDayMs"], [], at);
  const dayLengthMs = observationUnsigned(env.dayLengthMs, `${at}.dayLengthMs`);
  const timeOfDayMs = observationUnsigned(env.timeOfDayMs, `${at}.timeOfDayMs`);
  // Day length and name limits follow the kernel environment policy.
  if (dayLengthMs === "0" || BigInt(dayLengthMs) > 2n ** 53n)
    throw new ContractDecodeError(`${at}.dayLengthMs`, "outside environment day length range");
  if (BigInt(timeOfDayMs) >= BigInt(dayLengthMs))
    throw new ContractDecodeError(`${at}.timeOfDayMs`, "must be less than day length");
  function name(key: string): string {
    const text = string(env[key], `${at}.${key}`);
    if (text.length > 512 || text.trim() !== text)
      throw new ContractDecodeError(`${at}.${key}`, "invalid environment name");
    return text;
  }
  return {
    rainIntensity,
    environment: {
      phase: name("phase"),
      lightBand: name("lightBand"),
      temperatureBand: name("temperatureBand"),
      dayLengthMs,
      timeOfDayMs,
    },
  };
}
function parseLivingScene(value: unknown): LivingScene {
  const v = record(value, "scene");
  exactKeys(
    v,
    [
      "version",
      "privacyClass",
      "tenantId",
      "worldId",
      "timelineId",
      "spaceId",
      "revision",
      "simulationTime",
      "weather",
      "frames",
      "entities",
    ],
    [],
    "scene",
  );
  literalVersion(v.version, 1, "scene.version");
  if (v.privacyClass !== "public_scene")
    throw new ContractDecodeError("scene.privacyClass", "expected public_scene");
  const weather = decodeLivingWeather(v.weather, "scene.weather");
  const frames = array(v.frames, "scene.frames", decodeLivingFrame);
  const entities = array(v.entities, "scene.entities", decodeLivingEntity);
  const frameById = new Map(frames.map((frame) => [frame.frameId, frame]));
  if (
    frameById.size !== frames.length ||
    new Set(entities.map((entity) => entity.objectId)).size !== entities.length
  )
    throw new ContractDecodeError("scene", "duplicate identity");
  for (const entity of entities) {
    const frame = frameById.get(entity.pose.frameId);
    if (
      !frame ||
      frame.version !== entity.pose.frameVersion ||
      frame.dimensions !== entity.pose.coordinates.length
    )
      throw new ContractDecodeError("scene.entities", "pose must reference a supplied frame");
  }
  return {
    ...decodeBrowserScope({
      tenantId: v.tenantId,
      worldId: v.worldId,
      timelineId: v.timelineId,
      spaceId: v.spaceId,
    }),
    version: 1,
    privacyClass: "public_scene",
    revision: observationUnsigned(v.revision, "scene.revision"),
    simulationTime: observationUnsigned(v.simulationTime, "scene.simulationTime"),
    weather,
    frames,
    entities,
  };
}

/** The closed semantic categories of material feed items. */
export type WorldFeedCategory =
  | "weather"
  | "routine"
  | "wellbeing"
  | "growth"
  | "movement"
  | "portal"
  | "resource"
  | "lifecycle"
  | "object";
export const WORLD_FEED_CATEGORIES: readonly WorldFeedCategory[] = [
  "weather",
  "routine",
  "wellbeing",
  "growth",
  "movement",
  "portal",
  "resource",
  "lifecycle",
  "object",
];
/**
 * The canonical timeline clock. `speed` is simulation ms per wall ms. `dayLengthMs` is the installed
 * pack's environment day length; `day` is floor(simulationTime / dayLengthMs) + 1 and `timeOfDayMs`
 * is simulationTime mod dayLengthMs. All three are null when the pack declares no day length.
 * `placeSpeedPercent` is the place's own speed in percent of `speed`, present only while it isn't 100:
 * a place with too much happening slows its time, and then makes it up.
 */
export interface WorldClock {
  readonly simulationTime: string;
  readonly runState: "running" | "paused";
  readonly speed: number;
  readonly placeSpeedPercent?: number;
  readonly dayLengthMs: string | null;
  readonly day: string | null;
  readonly timeOfDayMs: string | null;
}
/** A ranked material item citing its public journal sources; `objectId` is null without an entity. */
export interface WorldFeedItem extends FeedSummary {
  readonly category: WorldFeedCategory;
  readonly objectId: ObjectId | null;
}
/**
 * A space's mode, set by the developer's server (`docs/protocols/usage.md`, "World modes"):
 * `restricted` makes no model or tool call, `read_only` takes no world command and starts no turn,
 * `paused` does neither.
 */
export type WorldMode = "active" | "restricted" | "read_only" | "paused";
export const WORLD_MODES: readonly WorldMode[] = ["active", "restricted", "read_only", "paused"];
/** A mode and its reason, a code every observer is shown; `active` has none. */
export interface WorldModeState {
  readonly mode: WorldMode;
  readonly reason: string | null;
}
/** Decodes a mode and its reason: 1 to 64 of `a-z`, `0-9` and `_`, or `null`; none when active. */
function parseWorldModeState(value: unknown, path = "worldMode"): WorldModeState {
  const v = record(value, path);
  exactKeys(v, ["mode", "reason"], [], path);
  const mode = literal(v.mode, WORLD_MODES, `${path}.mode`);
  const reason = v.reason === null ? null : string(v.reason, `${path}.reason`);
  if (reason !== null && !/^[a-z0-9_]{1,64}$/u.test(reason))
    throw new ContractDecodeError(`${path}.reason`, "expected 1 to 64 of a-z, 0-9 and _");
  if (mode === "active" && reason !== null)
    throw new ContractDecodeError(`${path}.reason`, "an active world has no reason");
  return Object.freeze({ mode, reason });
}
/** The observer clock-and-feed read's answer to an `ObservationRequest`; `feed` is ranked by the installed pack policy. */
export interface WorldStatus extends BrowserScope {
  readonly version: 1;
  readonly privacyClass: "public_scene";
  readonly revision: string;
  readonly clock: WorldClock;
  readonly feed: readonly WorldFeedItem[];
  /** The space's mode, present only when it is not `active`. */
  readonly mode?: WorldModeState;
}
function decodeWorldClock(value: unknown): WorldClock {
  const path = "status.clock";
  const v = record(value, path);
  exactKeys(
    v,
    ["simulationTime", "runState", "speed", "dayLengthMs", "day", "timeOfDayMs"],
    ["placeSpeedPercent"],
    path,
  );
  const simulationTime = observationUnsigned(v.simulationTime, `${path}.simulationTime`);
  const calendar =
    v.dayLengthMs === null
      ? null
      : BigInt(observationUnsigned(v.dayLengthMs, `${path}.dayLengthMs`));
  if (calendar === 0n)
    throw new ContractDecodeError(`${path}.dayLengthMs`, "expected a positive day length");
  const day = calendar === null ? null : (BigInt(simulationTime) / calendar + 1n).toString();
  const timeOfDayMs = calendar === null ? null : (BigInt(simulationTime) % calendar).toString();
  if (v.day !== day || v.timeOfDayMs !== timeOfDayMs)
    throw new ContractDecodeError(path, "day and time of day must follow the day length");
  return {
    simulationTime,
    runState: literal(v.runState, ["running", "paused"], `${path}.runState`),
    speed: observationPositive(v.speed, `${path}.speed`),
    ...(v.placeSpeedPercent === undefined
      ? {}
      : {
          placeSpeedPercent: observationPositive(v.placeSpeedPercent, `${path}.placeSpeedPercent`),
        }),
    dayLengthMs: calendar === null ? null : calendar.toString(),
    day,
    timeOfDayMs,
  };
}
function parseWorldStatus(value: unknown): WorldStatus {
  const v = record(value, "status");
  exactKeys(
    v,
    [
      "version",
      "privacyClass",
      "tenantId",
      "worldId",
      "timelineId",
      "spaceId",
      "revision",
      "clock",
      "feed",
    ],
    ["mode"],
    "status",
  );
  literalVersion(v.version, 1, "status.version");
  if (v.privacyClass !== "public_scene")
    throw new ContractDecodeError("status.privacyClass", "expected public_scene");
  return {
    ...decodeBrowserScope({
      tenantId: v.tenantId,
      worldId: v.worldId,
      timelineId: v.timelineId,
      spaceId: v.spaceId,
    }),
    version: 1,
    privacyClass: "public_scene",
    revision: observationUnsigned(v.revision, "status.revision"),
    clock: decodeWorldClock(v.clock),
    feed: array(v.feed, "status.feed", (item, path) => {
      const { category, objectId, ...summary } = record(item, path);
      return {
        ...decodeFeedSummary(summary, path),
        category: literal(category, WORLD_FEED_CATEGORIES, `${path}.category`),
        objectId:
          objectId === null ? null : decodeOpaqueId(objectId, "ObjectId", `${path}.objectId`),
      };
    }),
    ...(v.mode === undefined ? {} : { mode: decodeWorldModeState(v.mode, "status.mode") }),
  };
}
/** The JSON form of a `WorldStatus`: each feed item's simulation time as a decimal string. */
export function encodeWorldStatus(value: WorldStatus): Record<string, unknown> {
  return {
    ...value,
    feed: value.feed.map((item) => ({ ...item, simTimeMs: item.simTimeMs.toString() })),
  };
}

/** Public physical selection vocabulary; no arbitrary component or cognition payloads. */
export interface SelectionCursor {
  readonly observedRevision: string;
  readonly beforeSequence: string;
}
export interface EntitySelectionRequest extends BrowserScope {
  readonly version: 1;
  readonly objectId: ObjectId;
  readonly cursor?: SelectionCursor;
}
export interface SelectionNeeds {
  readonly hunger: number;
  readonly wetness: number;
  readonly integratedAt: string;
  readonly hungerRemainder: string;
  readonly wetnessRemainder: string;
}
export interface SelectionWellbeing {
  readonly thirst: number;
  readonly health: number;
  readonly comfort: "comfortable" | "uncomfortable";
  readonly integratedAt: string;
  readonly thirstRemainder: string;
  readonly healthRemainder: string;
}
export interface SelectionPlant {
  readonly stage: number;
  readonly growingMs: string;
  readonly wetness: number;
  readonly wetnessRemainder: string;
  readonly integratedAt: string;
}
export interface SelectionValues {
  readonly needs: SelectionNeeds | null;
  readonly wellbeing: SelectionWellbeing | null;
  readonly plant: SelectionPlant | null;
}
export interface SelectionResource {
  readonly kind: string;
  readonly quantity: number | string;
  readonly unit?: string;
}
/** Decodes the amount fields shared by selection, ecology and public causes. */
export function decodePublicAmount(
  v: Record<string, unknown>,
  path: string,
  positive = false,
): SelectionResource {
  const kind = string(v.kind, `${path}.kind`);
  if (kind === "food" || kind === "water") {
    if (v.unit !== undefined) throw new ContractDecodeError(path, "unexpected unit");
    const quantity = positive ? observationPositive : nonNegativeInteger;
    return { kind, quantity: quantity(v.quantity, `${path}.quantity`) };
  }
  if (kind.length > 64 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(kind))
    throw new ContractDecodeError(path, "invalid resource kind");
  return {
    kind,
    unit: string(v.unit, `${path}.unit`),
    quantity: string(v.quantity, `${path}.quantity`),
  };
}

export interface SelectionShelter {
  readonly rainProtection: number;
}
const SELECTION_ACTIONS = [
  "stay",
  "seek-food",
  "seek-shelter",
  "seek-water",
  "rest",
  "groom",
  "play",
  "investigate",
  "leave-den",
  "return-den",
  "look-for",
  "take-thing",
  "put-thing",
  "clear-plot",
  "draw-water",
  "harvest-plot",
  "plant-plot",
  "store-food",
  "trade",
  "water-plot",
] as const;
export interface SelectionAction {
  readonly kind: (typeof SELECTION_ACTIONS)[number];
  readonly targetObjectId: ObjectId | null;
}
export interface SelectionPhysical extends SelectionValues {
  readonly resource: SelectionResource | null;
  readonly shelter: SelectionShelter | null;
  readonly locationId: ObjectId | null;
  readonly selectedAction: SelectionAction | null;
  readonly lifecycle: "active" | "retired" | "dead" | null;
  /**
   * The voice the entity answers Talk in, from its Conversation mode component. Present only when
   * the entity declares one; an entity without it is not talkable.
   */
  readonly conversationMode?: VoiceMode;
}
export interface SelectionCurrentWellbeing {
  readonly thirst: number;
  readonly health: number;
  readonly thirstRemainder: string;
  readonly healthRemainder: string;
}
export interface SelectionCurrentPlant {
  readonly growingMs: string;
  readonly wetness: number;
  readonly wetnessRemainder: string;
}
export interface SelectionDerived {
  readonly needs: SelectionNeeds | null;
  readonly wellbeing: SelectionCurrentWellbeing | null;
  readonly plant: SelectionCurrentPlant | null;
  readonly canonical: false;
  readonly simulationTime: string;
}
function decisionFlag(value: unknown, path: string): true {
  if (value !== true) throw new ContractDecodeError(path, "expected true");
  return true;
}
export interface PublicActionSummary {
  readonly eventId: EventId;
  readonly actionId: ActionId;
  readonly commandId: CommandId;
  readonly type: string;
  readonly partitionSequence: string;
  readonly simulationTime: string;
  readonly recordedAt: string;
  /**
   * Present when the action records the entity's own decision: a type the world declares as a
   * decision record, or an event of a command whose effective actor is the entity.
   */
  readonly decision?: true;
}
export interface SelectionHistory {
  readonly observedRevision: string;
  readonly actions: readonly PublicActionSummary[];
  readonly beforeSequence: string | null;
}
function groundedRead(
  value: unknown,
  scope: BrowserScope,
  mode: readonly string[],
  revision?: string,
): AnswerGrounding {
  const grounding = decodeAnswerGrounding(value);
  if (
    !mode.includes(grounding.mode) ||
    grounding.sessionScope.sessionId !== null ||
    (revision !== undefined && grounding.groundedRevision !== BigInt(revision)) ||
    (["tenantId", "worldId", "timelineId", "spaceId"] as const).some(
      (key) => grounding.sessionScope.scope[key] !== scope[key],
    )
  )
    throw new ContractDecodeError("grounding", "answer context mismatch");
  return grounding;
}

export interface EntitySelection extends BrowserScope {
  readonly grounding: AnswerGrounding;
  readonly version: 1;
  readonly privacyClass: "public_scene";
  readonly objectId: ObjectId;
  readonly evidence: typeof SELECTION_EVIDENCE;
  readonly revision: string;
  readonly simulationTime: string;
  readonly entity: LivingEntity;
  readonly physical: SelectionPhysical;
  readonly derived: SelectionDerived;
  readonly history: SelectionHistory;
}

export function decodeEntitySelectionRequest(value: unknown): EntitySelectionRequest {
  const v = record(value, "selection");
  exactKeys(
    v,
    ["version", "tenantId", "worldId", "timelineId", "spaceId", "objectId"],
    ["cursor"],
    "selection",
  );
  const scope = decodeObservationRequest({
    version: v.version,
    tenantId: v.tenantId,
    worldId: v.worldId,
    timelineId: v.timelineId,
    spaceId: v.spaceId,
  });
  let cursor: SelectionCursor | undefined;
  if (v.cursor !== undefined) {
    const c = record(v.cursor, "selection.cursor");
    exactKeys(c, ["observedRevision", "beforeSequence"], [], "selection.cursor");
    cursor = {
      observedRevision: observationUnsigned(
        c.observedRevision,
        "selection.cursor.observedRevision",
      ),
      beforeSequence: observationUnsigned(c.beforeSequence, "selection.cursor.beforeSequence"),
    };
  }
  return {
    ...scope,
    objectId: decodeOpaqueId(v.objectId, "ObjectId"),
    ...(cursor === undefined ? {} : { cursor }),
  };
}
function decodeSelectionNeeds(value: unknown, path: string): SelectionNeeds | null {
  if (value === null) return null;
  const v = record(value, path);
  exactKeys(
    v,
    ["hunger", "wetness", "integratedAt", "hungerRemainder", "wetnessRemainder"],
    [],
    path,
  );
  return {
    hunger: nonNegativeInteger(v.hunger, `${path}.hunger`),
    wetness: nonNegativeInteger(v.wetness, `${path}.wetness`),
    integratedAt: observationUnsigned(v.integratedAt, `${path}.integratedAt`),
    hungerRemainder: observationUnsigned(v.hungerRemainder, `${path}.hungerRemainder`),
    wetnessRemainder: observationUnsigned(v.wetnessRemainder, `${path}.wetnessRemainder`),
  };
}
function decodeSelectionWellbeing(value: unknown, path: string): SelectionWellbeing | null {
  if (value === null) return null;
  const v = record(value, path);
  exactKeys(
    v,
    ["thirst", "health", "comfort", "integratedAt", "thirstRemainder", "healthRemainder"],
    [],
    path,
  );
  if (v.comfort !== "comfortable" && v.comfort !== "uncomfortable")
    throw new ContractDecodeError(path, "unknown comfort");
  return {
    thirst: nonNegativeInteger(v.thirst, `${path}.thirst`),
    health: nonNegativeInteger(v.health, `${path}.health`),
    comfort: v.comfort,
    integratedAt: observationUnsigned(v.integratedAt, `${path}.integratedAt`),
    thirstRemainder: observationUnsigned(v.thirstRemainder, `${path}.thirstRemainder`),
    healthRemainder: observationUnsigned(v.healthRemainder, `${path}.healthRemainder`),
  };
}
function decodeSelectionPlant(value: unknown, path: string): SelectionPlant | null {
  if (value === null) return null;
  const v = record(value, path);
  exactKeys(v, ["stage", "growingMs", "wetness", "wetnessRemainder", "integratedAt"], [], path);
  return {
    stage: nonNegativeInteger(v.stage, `${path}.stage`),
    growingMs: observationUnsigned(v.growingMs, `${path}.growingMs`),
    wetness: nonNegativeInteger(v.wetness, `${path}.wetness`),
    wetnessRemainder: observationUnsigned(v.wetnessRemainder, `${path}.wetnessRemainder`),
    integratedAt: observationUnsigned(v.integratedAt, `${path}.integratedAt`),
  };
}
function decodeSelectionValues(v: Record<string, unknown>, path: string): SelectionValues {
  return {
    needs: decodeSelectionNeeds(v.needs, `${path}.needs`),
    wellbeing: decodeSelectionWellbeing(v.wellbeing, `${path}.wellbeing`),
    plant: decodeSelectionPlant(v.plant, `${path}.plant`),
  };
}
export function decodeEntitySelection(value: unknown): EntitySelection {
  const v = record(value, "selection");
  exactKeys(
    v,
    [
      "version",
      "tenantId",
      "worldId",
      "timelineId",
      "spaceId",
      "privacyClass",
      "grounding",
      "objectId",
      "evidence",
      "revision",
      "simulationTime",
      "entity",
      "physical",
      "derived",
      "history",
    ],
    [],
    "selection",
  );
  const evidence = decodeEvidenceLabels(v.evidence, SELECTION_EVIDENCE, "selection.evidence");
  const request = decodeEntitySelectionRequest({
    version: v.version,
    tenantId: v.tenantId,
    worldId: v.worldId,
    timelineId: v.timelineId,
    spaceId: v.spaceId,
    objectId: v.objectId,
  });
  if (v.privacyClass !== "public_scene")
    throw new ContractDecodeError("selection.privacyClass", "expected public_scene");
  const entity = decodeLivingEntity(v.entity, "selection.entity");
  if (entity.objectId !== request.objectId)
    throw new ContractDecodeError("selection.entity", "identity mismatch");
  const physical = record(v.physical, "selection.physical");
  exactKeys(
    physical,
    [
      "needs",
      "wellbeing",
      "plant",
      "resource",
      "shelter",
      "locationId",
      "selectedAction",
      "lifecycle",
    ],
    ["conversationMode"],
    "selection.physical",
  );
  let resource: SelectionResource | null = null;
  if (physical.resource !== null) {
    const r = record(physical.resource, "selection.physical.resource");
    exactKeys(r, ["kind", "quantity"], ["unit"], "selection.physical.resource");
    resource = decodePublicAmount(r, "selection.physical.resource");
  }
  let shelter: SelectionShelter | null = null;
  if (physical.shelter !== null) {
    const s = record(physical.shelter, "selection.physical.shelter");
    exactKeys(s, ["rainProtection"], [], "selection.physical.shelter");
    shelter = {
      rainProtection: nonNegativeInteger(
        s.rainProtection,
        "selection.physical.shelter.rainProtection",
      ),
    };
  }
  const selectedAction =
    physical.selectedAction === null
      ? null
      : decodeSelectionAction(physical.selectedAction, "selection.physical.selectedAction");
  const lifecycle = physical.lifecycle;
  if (
    lifecycle !== null &&
    lifecycle !== "active" &&
    lifecycle !== "retired" &&
    lifecycle !== "dead"
  )
    throw new ContractDecodeError("selection.physical.lifecycle", "unknown lifecycle");
  const conversationMode =
    physical.conversationMode === undefined
      ? undefined
      : literal(
          physical.conversationMode,
          ["cognitive", "interpreted", "canonical"] as const satisfies readonly VoiceMode[],
          "selection.physical.conversationMode",
        );
  const derived = record(v.derived, "selection.derived");
  exactKeys(
    derived,
    ["canonical", "simulationTime", "needs", "wellbeing", "plant"],
    [],
    "selection.derived",
  );
  if (derived.canonical !== false)
    throw new ContractDecodeError(
      "selection.derived.canonical",
      "derived values must be non-canonical",
    );
  let currentWellbeing: SelectionCurrentWellbeing | null = null;
  if (derived.wellbeing !== null) {
    const w = record(derived.wellbeing, "selection.derived.wellbeing");
    exactKeys(
      w,
      ["thirst", "health", "thirstRemainder", "healthRemainder"],
      [],
      "selection.derived.wellbeing",
    );
    currentWellbeing = {
      thirst: nonNegativeInteger(w.thirst, "selection.derived.wellbeing.thirst"),
      health: nonNegativeInteger(w.health, "selection.derived.wellbeing.health"),
      thirstRemainder: observationUnsigned(
        w.thirstRemainder,
        "selection.derived.wellbeing.thirstRemainder",
      ),
      healthRemainder: observationUnsigned(
        w.healthRemainder,
        "selection.derived.wellbeing.healthRemainder",
      ),
    };
  }
  let currentPlant: SelectionCurrentPlant | null = null;
  if (derived.plant !== null) {
    const p = record(derived.plant, "selection.derived.plant");
    exactKeys(p, ["growingMs", "wetness", "wetnessRemainder"], [], "selection.derived.plant");
    currentPlant = {
      growingMs: observationUnsigned(p.growingMs, "selection.derived.plant.growingMs"),
      wetness: nonNegativeInteger(p.wetness, "selection.derived.plant.wetness"),
      wetnessRemainder: observationUnsigned(
        p.wetnessRemainder,
        "selection.derived.plant.wetnessRemainder",
      ),
    };
  }
  const history = record(v.history, "selection.history");
  exactKeys(history, ["observedRevision", "actions", "beforeSequence"], [], "selection.history");
  const actions = array(
    history.actions,
    "selection.history.actions",
    (value, path): PublicActionSummary => {
      const a = record(value, path);
      exactKeys(
        a,
        [
          "eventId",
          "actionId",
          "commandId",
          "type",
          "partitionSequence",
          "simulationTime",
          "recordedAt",
        ],
        ["decision"],
        path,
      );
      return {
        eventId: decodeOpaqueId(a.eventId, "EventId"),
        actionId: decodeOpaqueId(a.actionId, "ActionId"),
        commandId: decodeOpaqueId(a.commandId, "CommandId"),
        type: string(a.type, `${path}.type`),
        partitionSequence: observationUnsigned(a.partitionSequence, `${path}.partitionSequence`),
        simulationTime: observationUnsigned(a.simulationTime, `${path}.simulationTime`),
        recordedAt: string(a.recordedAt, `${path}.recordedAt`),
        ...(a.decision === undefined
          ? {}
          : { decision: decisionFlag(a.decision, `${path}.decision`) }),
      };
    },
  );
  const revision = observationUnsigned(v.revision, "selection.revision");
  const grounding = groundedRead(
    v.grounding,
    request,
    [
      physical.needs !== null || physical.resource !== null || physical.plant !== null
        ? "reactive"
        : "inspectable",
    ],
    revision,
  );
  if (
    grounding.citations.some(
      (citation) =>
        citation.kind !== "state_fact" ||
        citation.objectId !== request.objectId ||
        citation.path !== "entity" ||
        citation.revision !== BigInt(revision) ||
        citation.privacyClass !== "public_scene",
    )
  )
    throw new ContractDecodeError("selection.grounding.citations", "unresolved state fact");
  const simulationTime = observationUnsigned(v.simulationTime, "selection.simulationTime");
  const derivedTime = observationUnsigned(
    derived.simulationTime,
    "selection.derived.simulationTime",
  );
  const observedRevision = observationUnsigned(
    history.observedRevision,
    "selection.history.observedRevision",
  );
  const beforeSequence =
    history.beforeSequence === null
      ? null
      : observationUnsigned(history.beforeSequence, "selection.history.beforeSequence");
  if (
    observedRevision !== revision ||
    BigInt(derivedTime) < BigInt(simulationTime) ||
    actions.some(
      (action, index) =>
        BigInt(action.partitionSequence) === 0n ||
        (index > 0 &&
          BigInt(actions[index - 1]?.partitionSequence ?? "0") <= BigInt(action.partitionSequence)),
    ) ||
    (beforeSequence !== null &&
      actions.some((action) => BigInt(beforeSequence) > BigInt(action.partitionSequence)))
  )
    throw new ContractDecodeError("selection", "inconsistent time or history ordering");
  return {
    ...request,
    privacyClass: "public_scene",
    evidence,
    grounding,
    revision,
    simulationTime,
    entity,
    physical: {
      ...decodeSelectionValues(physical, "selection.physical"),
      resource,
      shelter,
      locationId:
        physical.locationId === null ? null : decodeOpaqueId(physical.locationId, "ObjectId"),
      selectedAction,
      lifecycle,
      ...(conversationMode === undefined ? {} : { conversationMode }),
    },
    derived: {
      needs: decodeSelectionNeeds(derived.needs, "selection.derived.needs"),
      wellbeing: currentWellbeing,
      plant: currentPlant,
      canonical: false,
      simulationTime: derivedTime,
    },
    history: { observedRevision, actions, beforeSequence },
  };
}

/**
 * The evidence class of an inspector value (Wave 3 §14, Wave 4 §11.1): `canonical` is PostgreSQL
 * journal truth as read; `derived` is computed from it (issue 740's earned-time values); `transient` is
 * request-local; `operational` is runtime or provider state observed at a time, possibly stale. The
 * one closed vocabulary for every inspector response (issue 852 the runtime-state view, issue 819 the rest).
 */
export const INSPECTOR_EVIDENCE_CLASSES = [
  "canonical",
  "derived",
  "transient",
  "operational",
] as const;
export type InspectorEvidenceClass = (typeof INSPECTOR_EVIDENCE_CLASSES)[number];

/** A response's evidence label map: exactly `expected`, so a relabelled part fails to decode. */
export function decodeEvidenceLabels<T extends Readonly<Record<string, InspectorEvidenceClass>>>(
  value: unknown,
  expected: T,
  path: string,
): T {
  const v = record(value, path);
  exactKeys(v, Object.keys(expected), [], path);
  for (const [key, label] of Object.entries(expected))
    if (literal(v[key], INSPECTOR_EVIDENCE_CLASSES, `${path}.${key}`) !== label)
      throw new ContractDecodeError(`${path}.${key}`, `expected ${label}`);
  return expected;
}

/** The selected-object view: journal state and history are canonical; issue 740's earned block derived. */
export const SELECTION_EVIDENCE = Object.freeze({
  entity: "canonical",
  physical: "canonical",
  derived: "derived",
  history: "canonical",
} as const satisfies Record<string, InspectorEvidenceClass>);

/** A command receipt's status, as the journal records it and the causal chain and Why answer it. */
export const COMMAND_RECEIPT_STATUSES = ["pending", "committed", "rejected", "failed"] as const;
export type CommandReceiptStatus = (typeof COMMAND_RECEIPT_STATUSES)[number];

/** Recorded Why: the retained receipt, traces and schedule rows as read; links computed from them. */
export const RECORDED_WHY_EVIDENCE = Object.freeze({
  receipt: "canonical",
  traces: "canonical",
  schedules: "canonical",
  links: "derived",
} as const satisfies Record<string, InspectorEvidenceClass>);

/** Where a recorded Why traversal started: its command, one event, or one schedule row. */
export type RecordedWhyEntry =
  | { readonly commandId: CommandId }
  | { readonly eventId: EventId }
  | { readonly scheduleId: string; readonly idempotencyKey: string };

/** Recorded evidence only; no browser intent in this envelope can mutate world state. */
export type RecordedWhyRequest = BrowserScope & {
  readonly version: 1;
  readonly includeResourceCauses?: true;
  readonly counterfactualPreviewTimelineId?: TimelineId;
} & RecordedWhyEntry;
export type PublicRoutineFeatureName =
  | "hunger"
  | "wetness"
  | "rain"
  | "protection"
  | "thirst"
  | "health"
  | "uncomfortable"
  | "U"
  | "travelMs"
  | "perceived"
  | "remembered"
  | "expectation"
  | "freshness";
export type PublicRoutineExclusion =
  | "outside-current-space-or-frame"
  | "no-rain-protection"
  | "not-perceived"
  | "believed-unavailable"
  | "unavailable"
  | "anothers"
  | "unreachable";
export interface PublicRoutineFeature {
  readonly name: PublicRoutineFeatureName;
  readonly value: string;
}
export interface PublicRoutineCandidate {
  readonly action: SelectionAction;
  readonly features: readonly PublicRoutineFeature[];
  readonly score: string;
  readonly excludedReason: PublicRoutineExclusion | null;
}
export interface PublicDecisionTrace {
  readonly draftIndex: number;
  readonly schemaVersion: 1;
  readonly objectId: ObjectId;
  readonly inputRevision: string;
  readonly simulationTime: string;
  readonly policyVersion: string;
  readonly selectionTier: "reflex" | "utility" | "policy";
  readonly candidates: readonly PublicRoutineCandidate[];
  readonly selectedAction: SelectionAction;
}
export interface PublicDecisionEvidence {
  readonly status: "available" | "unavailable" | "redacted";
  readonly drafts: readonly PublicDecisionTrace[];
}
export interface PublicCausalLinks {
  readonly parents: readonly CommandId[];
  readonly children: readonly CommandId[];
}
/** The event a character perceived and answered with the recorded command, by its own rule. */
export interface PublicPerceivedCause {
  readonly eventId: EventId;
  readonly commandId: CommandId;
}
/** A schedule row the recorded command scheduled or consumed: trigger and deadline (§11.1). */
export interface PublicScheduledAction {
  readonly scheduleId: string;
  readonly idempotencyKey: string;
  readonly kind: string;
  readonly dueAt: string;
  readonly status: "pending" | "done";
  readonly scheduledBy: CommandId;
  readonly completedBy: CommandId | null;
}
export type PublicCausalEntry =
  | { readonly kind: "command" }
  | { readonly kind: "event"; readonly eventId: EventId }
  | {
      readonly kind: "scheduled-action";
      readonly scheduleId: string;
      readonly idempotencyKey: string;
    };
export interface PublicResourceCause {
  readonly eventId: EventId;
  readonly simulationTime: string;
  readonly cause: "rain" | "growth" | "transfer" | "boundary-exchange" | "purchase" | "refund";
  readonly kind: string;
  readonly quantity: number | string;
  readonly unit?: string;
  readonly objectId: ObjectId;
  readonly fromObjectId?: ObjectId;
  readonly processId?: string;
  readonly boundaryId?: string;
  readonly boundaryName?: string;
  readonly actorId?: ObjectId;
  readonly direction?: "import" | "export";
}

function decodePublicResourceCause(value: unknown, path: string): PublicResourceCause {
  const v = record(value, path);
  exactKeys(
    v,
    ["eventId", "simulationTime", "cause", "kind", "quantity", "objectId"],
    ["unit", "fromObjectId", "processId", "boundaryId", "boundaryName", "actorId", "direction"],
    path,
  );
  const cause = literal(
    v.cause,
    ["rain", "growth", "transfer", "boundary-exchange", "purchase", "refund"],
    `${path}.cause`,
  );
  const amount = decodePublicAmount(v, path, true);
  if (
    (cause === "transfer") !== (v.fromObjectId !== undefined) ||
    (cause !== "transfer" && v.processId !== undefined) ||
    (cause === "rain" && amount.kind !== "water") ||
    (cause === "growth" && amount.kind !== "food") ||
    ["boundaryId", "boundaryName", "actorId", "direction"].some(
      (key) => (cause === "boundary-exchange") !== (v[key] !== undefined),
    )
  )
    throw new ContractDecodeError(path, "incompatible physical resource cause");
  return {
    eventId: decodeOpaqueId(v.eventId, "EventId", `${path}.eventId`),
    simulationTime: observationUnsigned(v.simulationTime, `${path}.simulationTime`),
    cause,
    ...amount,
    objectId: decodeOpaqueId(v.objectId, "ObjectId", `${path}.objectId`),
    ...(v.fromObjectId === undefined
      ? {}
      : { fromObjectId: decodeOpaqueId(v.fromObjectId, "ObjectId", `${path}.fromObjectId`) }),
    ...(v.processId === undefined ? {} : { processId: string(v.processId, `${path}.processId`) }),
    ...(cause === "boundary-exchange"
      ? {
          boundaryId: string(v.boundaryId, `${path}.boundaryId`),
          boundaryName: string(v.boundaryName, `${path}.boundaryName`),
          actorId: decodeOpaqueId(v.actorId, "ObjectId", `${path}.actorId`),
          direction: literal(v.direction, ["import", "export"], `${path}.direction`),
        }
      : {}),
  };
}

const POLICY_WHY_OUTCOMES = [...SELECTION_ACTIONS, "abstained", "invalidated"] as const;
type PolicyWhyOutcome = (typeof POLICY_WHY_OUTCOMES)[number];
export interface RecordedCounterfactualWhy {
  readonly previewTimelineId: TimelineId;
  readonly evaluator: "bounded-compiled-policy" | "clockgrove.routine-utility";
  readonly draftIndex?: number;
  readonly selection: "changed" | "unchanged";
  readonly actual: {
    readonly label: "actual";
    readonly outcome: PolicyWhyOutcome;
    readonly resultHash: string;
  };
  readonly hypothetical: {
    readonly label: "hypothetical";
    readonly outcome: PolicyWhyOutcome;
    readonly resultHash: string;
  };
}
export function decodeCounterfactualWhy(value: unknown): RecordedCounterfactualWhy {
  const path = "why.counterfactual";
  const v = record(value, path);
  const evaluator = literal(
    v.evaluator,
    ["bounded-compiled-policy", "clockgrove.routine-utility"] as const,
    path,
  );
  exactKeys(
    v,
    [
      "previewTimelineId",
      "evaluator",
      "selection",
      "actual",
      "hypothetical",
      ...(evaluator === "clockgrove.routine-utility" ? ["draftIndex"] : []),
    ],
    [],
    path,
  );
  function side<L extends "actual" | "hypothetical">(label: L) {
    const row = record(v[label], `${path}.${label}`);
    exactKeys(row, ["label", "outcome", "resultHash"], [], path);
    const resultHash = string(row.resultHash, path);
    if (!/^[a-f0-9]{64}$/.test(resultHash))
      throw new ContractDecodeError(path, "expected recorded result hash");
    return {
      label: literal(row.label, [label], path),
      outcome: literal(row.outcome, POLICY_WHY_OUTCOMES, path),
      resultHash,
    };
  }
  return {
    previewTimelineId: decodeOpaqueId(v.previewTimelineId, "TimelineId"),
    evaluator,
    ...(evaluator === "clockgrove.routine-utility"
      ? { draftIndex: nonNegativeInteger(v.draftIndex, path) }
      : {}),
    selection: literal(v.selection, ["changed", "unchanged"], path),
    actual: side("actual"),
    hypothetical: side("hypothetical"),
  };
}
function decodeConfirmation(v: Record<string, unknown>, path: string) {
  if (!Object.hasOwn(v, "confirmed")) return {};
  if (v.confirmed !== true) throw new ContractDecodeError(`${path}.confirmed`, "expected true");
  return { confirmed: true as const };
}

export interface PublicVisitorUse {
  readonly confirmed?: true;
  readonly eventId: EventId;
  readonly use: "strike" | "open" | "pry" | "consume";
  readonly toolId: ObjectId;
  readonly targetId: ObjectId;
}

export function decodePublicVisitorUse(value: unknown): PublicVisitorUse {
  const path = "why.visitorUse";
  const v = record(value, path);
  exactKeys(v, ["eventId", "use", "toolId", "targetId"], ["confirmed"], path);
  return {
    ...decodeConfirmation(v, path),
    eventId: decodeOpaqueId(v.eventId, "EventId", `${path}.eventId`),
    use: literal(v.use, ["strike", "open", "pry", "consume"], `${path}.use`),
    toolId: decodeOpaqueId(v.toolId, "ObjectId", `${path}.toolId`),
    targetId: decodeOpaqueId(v.targetId, "ObjectId", `${path}.targetId`),
  };
}

const refereeRefusalCodes = [
  "state-condition",
  "no-effect",
  "not-offered",
  "not-joined",
  "entry-denied",
  "unknown-target",
  "group",
  "unknown-use",
  "same-object",
  "tool-unreachable",
  "target-unreachable",
  "tool-unsupported",
  "target-unsupported",
  "policy-denied",
  "missing-physics",
  "unusable",
  "already-opened",
  "unavailable",
  "timeout",
  "rate_limited",
  "refused",
  "request_rejected",
  "invalid_output",
  "budget_exceeded",
  "spend-cap-reached",
  "input_too_large",
  "cancelled",
] as const;

const discoveryReason = "You discovered something.";

/** What a referee's ruling did. A blow at a group leaves no mark: it takes `lost` of them. */
export type PublicVisitorReferee = {
  readonly eventId: EventId;
  readonly reason: string;
  readonly disclosure: { readonly voiceMode: "interpreted"; readonly text: "AI decision" };
} & (
  | { readonly changed: false; readonly code?: (typeof refereeRefusalCodes)[number] }
  | {
      readonly changed: true;
      readonly reason: typeof discoveryReason;
      readonly mark?: never;
      readonly confirmed?: never;
    }
  | { readonly changed: true; readonly mark: 1 | 2 | 3; readonly confirmed?: true }
  | {
      readonly changed: true;
      readonly mark?: never;
      readonly lost: { readonly kind: string; readonly quantity: number };
      readonly confirmed?: true;
    }
);

export function decodePublicVisitorReferee(value: unknown): PublicVisitorReferee {
  const path = "why.visitorReferee";
  const v = record(value, path);
  exactKeys(
    v,
    ["eventId", "changed", "reason", "disclosure"],
    v.changed === true ? ["mark", "lost", "confirmed"] : ["code"],
    path,
  );
  const disclosure = record(v.disclosure, `${path}.disclosure`);
  exactKeys(disclosure, ["voiceMode", "text"], [], `${path}.disclosure`);
  const outcome = {
    eventId: decodeOpaqueId(v.eventId, "EventId", `${path}.eventId`),
    reason: string(v.reason, `${path}.reason`),
    disclosure: {
      voiceMode: literal(disclosure.voiceMode, ["interpreted"], `${path}.disclosure.voiceMode`),
      text: literal(disclosure.text, ["AI decision"], `${path}.disclosure.text`),
    },
  };
  if (v.changed === false)
    return {
      ...outcome,
      changed: false,
      ...(Object.hasOwn(v, "code")
        ? { code: literal(v.code, refereeRefusalCodes, `${path}.code`) }
        : {}),
    };
  if (v.changed !== true) throw new ContractDecodeError(`${path}.changed`, "expected a boolean");
  if (Object.hasOwn(v, "lost") && !Object.hasOwn(v, "mark")) {
    const lost = record(v.lost, `${path}.lost`);
    exactKeys(lost, ["kind", "quantity"], [], `${path}.lost`);
    const { quantity } = lost;
    if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1)
      throw new ContractDecodeError(`${path}.lost.quantity`, "expected whole units");
    const kind = string(lost.kind, `${path}.lost.kind`);
    return { ...outcome, changed: true, lost: { kind, quantity }, ...decodeConfirmation(v, path) };
  }
  if (!Object.hasOwn(v, "mark") && !Object.hasOwn(v, "confirmed"))
    return {
      ...outcome,
      changed: true,
      reason: literal(v.reason, [discoveryReason], `${path}.reason`),
    };
  if (Object.hasOwn(v, "lost") || (v.mark !== 1 && v.mark !== 2 && v.mark !== 3))
    throw new ContractDecodeError(`${path}.mark`, "expected a mark grade from 1 to 3");
  return { ...outcome, changed: true, mark: v.mark, ...decodeConfirmation(v, path) };
}

const orderSteps = [
  "given",
  "moved",
  "told",
  "tried",
  "held",
  "stopped",
  "arrived",
  "reported",
] as const;

/** One step of an order a visitor gave a character, as the journal recorded it. */
export interface PublicOrderStep {
  readonly eventId: EventId;
  readonly step: (typeof orderSteps)[number];
  /** Who carried the order then, or its word. */
  readonly objectId: ObjectId;
  /** Where they were. */
  readonly spaceId: SpaceId;
  readonly simulationTime: string;
  /** What came of the task, on `tried`. */
  readonly result?: string;
  /** What kept them from going on, on `held` and `stopped`. */
  readonly cause?: string;
}

function decodePublicOrderStep(value: unknown, path: string): PublicOrderStep {
  const v = record(value, path);
  exactKeys(
    v,
    ["eventId", "step", "objectId", "spaceId", "simulationTime"],
    ["result", "cause"],
    path,
  );
  return {
    eventId: decodeOpaqueId(v.eventId, "EventId", `${path}.eventId`),
    step: literal(v.step, orderSteps, `${path}.step`),
    objectId: decodeOpaqueId(v.objectId, "ObjectId", `${path}.objectId`),
    spaceId: decodeOpaqueId(v.spaceId, "SpaceId", `${path}.spaceId`),
    simulationTime: observationUnsigned(v.simulationTime, `${path}.simulationTime`),
    ...(v.result === undefined ? {} : { result: string(v.result, `${path}.result`) }),
    ...(v.cause === undefined ? {} : { cause: string(v.cause, `${path}.cause`) }),
  };
}

/** Operator-only evidence from the installed pack. Calls are ordered within the run. */
export interface OpeningCause {
  readonly eventId: EventId;
  readonly type: string;
  readonly simulationTime: string;
  readonly call: number;
  readonly actor?: string;
  readonly target?: string;
  readonly root?: string;
  readonly rule?: {
    readonly id: string;
    readonly commandId: string;
    readonly trigger: string;
    readonly key: string;
    readonly source?: EventId;
  };
}

function decodeOpeningCause(value: unknown, path: string): OpeningCause {
  const v = record(value, path);
  exactKeys(
    v,
    ["eventId", "type", "simulationTime", "call"],
    ["actor", "target", "root", "rule"],
    path,
  );
  const r = v.rule === undefined ? undefined : record(v.rule, path + ".rule");
  if (r) exactKeys(r, ["id", "commandId", "trigger", "key"], ["source"], path + ".rule");
  return {
    eventId: decodeOpaqueId(v.eventId, "EventId"),
    type: string(v.type, path + ".type"),
    simulationTime: observationUnsigned(v.simulationTime, path + ".simulationTime"),
    call: nonNegativeInteger(v.call, path + ".call"),
    ...(v.actor !== undefined && { actor: string(v.actor, path + ".actor") }),
    ...(v.target !== undefined && { target: string(v.target, path + ".target") }),
    ...(v.root !== undefined && { root: string(v.root, path + ".root") }),
    ...(r && {
      rule: {
        id: string(r.id, path + ".rule.id"),
        commandId: string(r.commandId, path + ".rule.commandId"),
        trigger: string(r.trigger, path + ".rule.trigger"),
        key: string(r.key, path + ".rule.key"),
        ...(r.source !== undefined && { source: decodeOpaqueId(r.source, "EventId") }),
      },
    }),
  };
}

interface RecordedWhyBase extends BrowserScope {
  readonly grounding: AnswerGrounding;
  readonly version: 1;
  readonly evidence: typeof RECORDED_WHY_EVIDENCE;
  readonly entry: PublicCausalEntry;
  readonly commandId: CommandId;
  readonly actionId: ActionId | null;
  readonly channel?: string;
  readonly receiptStatus: "pending" | "committed" | "rejected" | "failed";
  readonly traces: PublicDecisionEvidence;
  readonly resourceCauses?: readonly PublicResourceCause[];
  readonly visitorUse?: PublicVisitorUse;
  readonly visitorReferee?: PublicVisitorReferee;
  /** How far the order this command gave got, and where it stopped. */
  readonly orderSteps?: readonly PublicOrderStep[];
  readonly schedules: readonly PublicScheduledAction[];
  readonly links: PublicCausalLinks;
  /** Present when the caller may read that event; its command is one of `links.parents`. */
  readonly perceivedCause?: PublicPerceivedCause;
  /** Players took the command back: it is recorded, and out of play. */
  readonly takenBack?: true;
}
export type RecordedWhy = RecordedWhyBase &
  (
    | { readonly privacyClass: "public_scene"; readonly counterfactual?: never }
    | {
        readonly privacyClass: "operator_evidence";
        readonly opening: readonly OpeningCause[];
        readonly counterfactual?: never;
      }
    | {
        readonly privacyClass: "private_cognition";
        readonly counterfactual: RecordedCounterfactualWhy;
      }
  );
const WHY_SCOPE_KEYS = ["version", "tenantId", "worldId", "timelineId", "spaceId"];
/** Exactly one entry: `commandId`, `eventId`, or `scheduleId` with `idempotencyKey`. */
export function decodeRecordedWhyRequest(value: unknown): RecordedWhyRequest {
  const v = record(value, "why");
  const entryKeys =
    "eventId" in v
      ? ["eventId"]
      : "scheduleId" in v
        ? ["scheduleId", "idempotencyKey"]
        : ["commandId"];
  exactKeys(
    v,
    [...WHY_SCOPE_KEYS, ...entryKeys],
    ["includeResourceCauses", "counterfactualPreviewTimelineId"],
    "why",
  );
  if (v.includeResourceCauses !== undefined && v.includeResourceCauses !== true)
    throw new ContractDecodeError("why.includeResourceCauses", "expected true");
  const scope = decodeObservationRequest({
    version: v.version,
    tenantId: v.tenantId,
    worldId: v.worldId,
    timelineId: v.timelineId,
    spaceId: v.spaceId,
  });
  const entry: RecordedWhyEntry =
    "eventId" in v
      ? { eventId: decodeOpaqueId(v.eventId, "EventId") }
      : "scheduleId" in v
        ? {
            scheduleId: string(v.scheduleId, "why.scheduleId"),
            idempotencyKey: string(v.idempotencyKey, "why.idempotencyKey"),
          }
        : { commandId: decodeOpaqueId(v.commandId, "CommandId") };
  const preview =
    v.counterfactualPreviewTimelineId === undefined
      ? undefined
      : decodeOpaqueId(v.counterfactualPreviewTimelineId, "TimelineId");
  // Schedule and preview identifiers retain their bounds; scope uses the observation contract.
  for (const id of [
    ...("scheduleId" in entry ? [entry.scheduleId, entry.idempotencyKey] : []),
    ...(preview === undefined ? [] : [preview]),
  ])
    if (id === "" || new TextEncoder().encode(id).length > MAX_ID_OCTETS)
      throw new ContractDecodeError("why", "inspector ID length out of range");
  return {
    ...scope,
    ...entry,
    ...(preview === undefined ? {} : { counterfactualPreviewTimelineId: preview }),
    ...(v.includeResourceCauses === true ? { includeResourceCauses: true as const } : {}),
  };
}
function decodePublicScheduledAction(value: unknown, path: string): PublicScheduledAction {
  const v = record(value, path);
  exactKeys(
    v,
    ["scheduleId", "idempotencyKey", "kind", "dueAt", "status", "scheduledBy", "completedBy"],
    [],
    path,
  );
  const status = literal(v.status, ["pending", "done"], `${path}.status`);
  const completedBy =
    v.completedBy === null
      ? null
      : decodeOpaqueId(v.completedBy, "CommandId", `${path}.completedBy`);
  if ((status === "done") !== (completedBy !== null))
    throw new ContractDecodeError(`${path}.completedBy`, "a done row names its completing command");
  return {
    scheduleId: string(v.scheduleId, `${path}.scheduleId`),
    idempotencyKey: string(v.idempotencyKey, `${path}.idempotencyKey`),
    kind: string(v.kind, `${path}.kind`),
    dueAt: observationUnsigned(v.dueAt, `${path}.dueAt`),
    status,
    scheduledBy: decodeOpaqueId(v.scheduledBy, "CommandId", `${path}.scheduledBy`),
    completedBy,
  };
}
function decodePublicCausalEntry(value: unknown): PublicCausalEntry {
  const v = record(value, "why.entry");
  const kind = literal(v.kind, ["command", "event", "scheduled-action"], "why.entry.kind");
  if (kind === "command") {
    exactKeys(v, ["kind"], [], "why.entry");
    return { kind };
  }
  if (kind === "event") {
    exactKeys(v, ["kind", "eventId"], [], "why.entry");
    return { kind, eventId: decodeOpaqueId(v.eventId, "EventId", "why.entry.eventId") };
  }
  exactKeys(v, ["kind", "scheduleId", "idempotencyKey"], [], "why.entry");
  return {
    kind,
    scheduleId: string(v.scheduleId, "why.entry.scheduleId"),
    idempotencyKey: string(v.idempotencyKey, "why.entry.idempotencyKey"),
  };
}
export function decodeSelectionAction(value: unknown, path: string): SelectionAction {
  const a = record(value, path);
  exactKeys(a, ["kind", "targetObjectId"], [], path);
  const kind = SELECTION_ACTIONS.find((known) => known === a.kind);
  if (kind === undefined) throw new ContractDecodeError(path, "unknown action kind");
  return {
    kind,
    targetObjectId: a.targetObjectId === null ? null : decodeOpaqueId(a.targetObjectId, "ObjectId"),
  };
}
export function decodePublicRoutineFeatureName(
  value: unknown,
  path: string,
): PublicRoutineFeatureName {
  if (
    value !== "hunger" &&
    value !== "wetness" &&
    value !== "rain" &&
    value !== "protection" &&
    value !== "thirst" &&
    value !== "health" &&
    value !== "uncomfortable" &&
    value !== "U" &&
    value !== "travelMs" &&
    value !== "perceived" &&
    value !== "remembered" &&
    value !== "expectation" &&
    value !== "freshness"
  )
    throw new ContractDecodeError(path, "unknown public routine feature");
  return value;
}
export function decodePublicRoutineExclusion(
  value: unknown,
  path: string,
): PublicRoutineExclusion | null {
  if (
    value !== null &&
    value !== "outside-current-space-or-frame" &&
    value !== "no-rain-protection" &&
    value !== "not-perceived" &&
    value !== "believed-unavailable" &&
    value !== "unavailable" &&
    value !== "anothers" &&
    value !== "unreachable"
  )
    throw new ContractDecodeError(path, "unknown public routine exclusion");
  return value;
}
function decodePublicRoutineCandidate(value: unknown, path: string): PublicRoutineCandidate {
  const v = record(value, path);
  exactKeys(v, ["action", "features", "score", "excludedReason"], [], path);
  const features = array(v.features, `${path}.features`, (value, path): PublicRoutineFeature => {
    const f = record(value, path);
    exactKeys(f, ["name", "value"], [], path);
    return {
      name: decodePublicRoutineFeatureName(f.name, `${path}.name`),
      value: observationDecimal(f.value, `${path}.value`),
    };
  });
  if (new Set(features.map((feature) => feature.name)).size !== features.length)
    throw new ContractDecodeError(path, "duplicate routine feature");
  return {
    action: decodeSelectionAction(v.action, `${path}.action`),
    features,
    score: observationDecimal(v.score, `${path}.score`),
    excludedReason: decodePublicRoutineExclusion(v.excludedReason, `${path}.excludedReason`),
  };
}
function decodePublicDecisionTrace(value: unknown, path: string): PublicDecisionTrace {
  const v = record(value, path);
  exactKeys(
    v,
    [
      "draftIndex",
      "schemaVersion",
      "objectId",
      "inputRevision",
      "simulationTime",
      "policyVersion",
      "selectionTier",
      "candidates",
      "selectedAction",
    ],
    [],
    path,
  );
  literalVersion(v.schemaVersion, 1, `${path}.schemaVersion`);
  if (v.selectionTier !== "reflex" && v.selectionTier !== "utility" && v.selectionTier !== "policy")
    throw new ContractDecodeError(path, "unknown selection tier");
  return {
    draftIndex: nonNegativeInteger(v.draftIndex, `${path}.draftIndex`),
    schemaVersion: 1,
    objectId: decodeOpaqueId(v.objectId, "ObjectId"),
    inputRevision: observationUnsigned(v.inputRevision, `${path}.inputRevision`),
    simulationTime: observationUnsigned(v.simulationTime, `${path}.simulationTime`),
    policyVersion: string(v.policyVersion, `${path}.policyVersion`),
    selectionTier: v.selectionTier,
    candidates: array(v.candidates, `${path}.candidates`, decodePublicRoutineCandidate),
    selectedAction: decodeSelectionAction(v.selectedAction, `${path}.selectedAction`),
  };
}
function decodePublicPerceivedCause(value: unknown): PublicPerceivedCause {
  const v = record(value, "why.perceivedCause");
  exactKeys(v, ["eventId", "commandId"], [], "why.perceivedCause");
  return {
    eventId: decodeOpaqueId(v.eventId, "EventId", "why.perceivedCause.eventId"),
    commandId: decodeOpaqueId(v.commandId, "CommandId", "why.perceivedCause.commandId"),
  };
}
export function decodeRecordedWhy(value: unknown): RecordedWhy {
  const v = record(value, "why");
  exactKeys(
    v,
    [
      "version",
      "tenantId",
      "worldId",
      "timelineId",
      "spaceId",
      "privacyClass",
      "grounding",
      "evidence",
      "entry",
      "commandId",
      "actionId",
      "receiptStatus",
      "traces",
      "schedules",
      "links",
    ],
    [
      "resourceCauses",
      "visitorUse",
      "visitorReferee",
      "orderSteps",
      "channel",
      "counterfactual",
      "opening",
      "perceivedCause",
      "takenBack",
    ],
    "why",
  );
  const evidence = decodeEvidenceLabels(v.evidence, RECORDED_WHY_EVIDENCE, "why.evidence");
  const entry = decodePublicCausalEntry(v.entry);
  const schedules = array(v.schedules, "why.schedules", decodePublicScheduledAction);
  if (
    entry.kind === "scheduled-action" &&
    !schedules.some(
      (row) => row.scheduleId === entry.scheduleId && row.idempotencyKey === entry.idempotencyKey,
    )
  )
    throw new ContractDecodeError("why.entry", "the entry's schedule row is not listed");
  const request = decodeRecordedWhyRequest({
    version: v.version,
    tenantId: v.tenantId,
    worldId: v.worldId,
    timelineId: v.timelineId,
    spaceId: v.spaceId,
    commandId: v.commandId,
  });
  if (v.opening !== undefined && v.counterfactual !== undefined)
    throw new ContractDecodeError("why.opening", "opening and preview evidence are separate");
  const disclosure =
    v.opening !== undefined
      ? {
          privacyClass: literal(v.privacyClass, ["operator_evidence"] as const, "why.privacyClass"),
          opening: array(v.opening, "why.opening", decodeOpeningCause),
        }
      : v.counterfactual === undefined
        ? { privacyClass: literal(v.privacyClass, ["public_scene"] as const, "why.privacyClass") }
        : {
            privacyClass: literal(
              v.privacyClass,
              ["private_cognition"] as const,
              "why.privacyClass",
            ),
            counterfactual: decodeCounterfactualWhy(v.counterfactual),
          };
  if (
    v.receiptStatus !== "pending" &&
    v.receiptStatus !== "committed" &&
    v.receiptStatus !== "rejected" &&
    v.receiptStatus !== "failed"
  )
    throw new ContractDecodeError("why.receiptStatus", "unknown receipt status");
  const t = record(v.traces, "why.traces");
  exactKeys(t, ["status", "drafts"], [], "why.traces");
  if (t.status !== "available" && t.status !== "unavailable" && t.status !== "redacted")
    throw new ContractDecodeError("why.traces.status", "unknown evidence status");
  const drafts = array(t.drafts, "why.traces.drafts", decodePublicDecisionTrace);
  if (t.status !== "available" && drafts.length !== 0)
    throw new ContractDecodeError("why.traces.drafts", "unavailable evidence cannot carry drafts");
  const links = record(v.links, "why.links");
  exactKeys(links, ["parents", "children"], [], "why.links");
  const parents = array(links.parents, "why.links.parents", (value) =>
    decodeOpaqueId(value, "CommandId"),
  );
  if (v.takenBack !== undefined && v.takenBack !== true)
    throw new ContractDecodeError("why.takenBack", "expected true");
  const perceivedCause =
    v.perceivedCause === undefined ? undefined : decodePublicPerceivedCause(v.perceivedCause);
  if (perceivedCause && !parents.includes(perceivedCause.commandId))
    throw new ContractDecodeError("why.perceivedCause.commandId", "expected a linked parent");
  const grounding = groundedRead(v.grounding, request, ["canonical"]);
  const visitorUse = v.visitorUse === undefined ? undefined : decodePublicVisitorUse(v.visitorUse);
  const visitorReferee =
    v.visitorReferee === undefined ? undefined : decodePublicVisitorReferee(v.visitorReferee);
  const steps =
    v.orderSteps === undefined
      ? undefined
      : array(v.orderSteps, "why.orderSteps", (step, index) =>
          decodePublicOrderStep(step, `why.orderSteps[${index}]`),
        );
  for (const [field, outcome] of [
    ["visitorUse", visitorUse],
    ["visitorReferee", visitorReferee],
    ...(steps ?? []).map((step) => ["orderSteps", step] as const),
  ] as const) {
    if (
      outcome &&
      !grounding.citations.some(
        (citation) =>
          citation.kind === "journal_event" &&
          citation.privacyClass === "public_scene" &&
          citation.eventId === outcome.eventId,
      )
    )
      throw new ContractDecodeError(`why.${field}`, "missing public event citation");
  }
  return {
    ...request,
    ...disclosure,
    evidence,
    grounding,
    ...(visitorUse && { visitorUse }),
    ...(visitorReferee && { visitorReferee }),
    ...(steps && { orderSteps: steps }),
    entry,
    commandId: decodeOpaqueId(v.commandId, "CommandId"),
    schedules,
    ...(v.resourceCauses === undefined
      ? {}
      : {
          resourceCauses: array(v.resourceCauses, "why.resourceCauses", decodePublicResourceCause),
        }),
    actionId: v.actionId === null ? null : decodeOpaqueId(v.actionId, "ActionId"),
    receiptStatus: v.receiptStatus,
    ...(v.channel === undefined ? {} : { channel: string(v.channel, "why.channel") }),
    traces: { status: t.status, drafts },
    links: {
      parents,
      children: array(links.children, "why.links.children", (value) =>
        decodeOpaqueId(value, "CommandId"),
      ),
    },
    ...(perceivedCause && { perceivedCause }),
    ...(v.takenBack && { takenBack: true as const }),
  };
}

/** Projects a decoded retained kernel draft into the closed shared-browser vocabulary. */
export function decodePublicRoutineDraft(value: unknown, draftIndex: number): PublicDecisionTrace {
  const draft = record(value, "draft");
  if (draft.kind !== "routine") throw new ContractDecodeError("draft.kind", "expected routine");
  const d = record(draft.decision, "draft.decision");
  const action = (value: unknown, path: string): SelectionAction => {
    const a = record(value, path);
    return decodeSelectionAction({ kind: a.kind, targetObjectId: a.targetObjectId ?? null }, path);
  };
  const candidates = array(d.candidates, "draft.decision.candidates", (value, path) => {
    const c = record(value, path);
    const features = record(c.features, `${path}.features`);
    return {
      action: action(c.action, `${path}.action`),
      features: Object.keys(features)
        .filter((name) => name !== "personalityPreference" && name !== "personalityAversion")
        .sort()
        .map((name) => ({
          name,
          value: bigintValue(features[name], `${path}.features.${name}`).toString(),
        })),
      score: bigintValue(c.score, `${path}.score`).toString(),
      excludedReason: c.excludedReason ?? null,
    };
  });
  return decodePublicDecisionTrace(
    {
      draftIndex,
      schemaVersion: d.schemaVersion,
      objectId: d.objectId,
      inputRevision: bigintValue(d.inputRevision, "draft.decision.inputRevision").toString(),
      simulationTime: bigintValue(d.simulationTime, "draft.decision.simulationTime").toString(),
      policyVersion: d.policyVersion,
      selectionTier: d.selectionTier,
      candidates,
      selectedAction: action(d.selectedAction, "draft.decision.selectedAction"),
    },
    "draft.decision",
  );
}

export function decodeBrowserScope(value: unknown): BrowserScope {
  const result = parseBrowserScope(value);
  decodeSceneWire(validateBrowserScope, value, "browserScope");
  return result;
}

export function decodeObservationRequest(value: unknown): ObservationRequest {
  const result = parseObservationRequest(value);
  decodeSceneWire(validateObservationRequest, value, "observationRequest");
  return result;
}

export function decodeWorldDirectoryRequest(value: unknown): WorldDirectoryRequest {
  const result = parseWorldDirectoryRequest(value);
  decodeSceneWire(validateWorldDirectoryRequest, value, "worldDirectoryRequest");
  return result;
}

export function decodeWorldDirectory(value: unknown): WorldDirectory {
  const result = parseWorldDirectory(value);
  decodeSceneWire(validateWorldDirectory, value, "worldDirectory");
  return result;
}

export function decodeWorldReadiness(value: unknown): WorldReadiness {
  const result = parseWorldReadiness(value);
  decodeSceneWire(validateWorldReadiness, value, "worldReadiness");
  return result;
}

export function decodeDiagnosticSceneProjection(value: unknown): DiagnosticSceneProjection {
  const result = parseDiagnosticSceneProjection(value);
  decodeSceneWire(validateDiagnosticSceneProjection, value, "diagnosticSceneProjection");
  return result;
}

export function decodeProjectionMessage(value: unknown): ProjectionMessage {
  const result = parseProjectionMessage(value);
  decodeSceneWire(validateProjectionMessage, value, "projectionMessage");
  return result;
}

export function decodeLivingFrame(value: unknown, path: string): LivingSpatialFrame {
  const result = parseLivingFrame(value, path);
  decodeSceneWire(validateLivingFrame, value, path);
  return result;
}

export function decodeLivingPose(value: unknown, path: string): LivingPose {
  const result = parseLivingPose(value, path);
  decodeSceneWire(validateLivingPose, value, path);
  return result;
}

export function decodeLivingEntity(value: unknown, path: string): LivingEntity {
  const result = parseLivingEntity(value, path);
  decodeSceneWire(validateLivingEntity, value, path);
  return result;
}

export function decodeLivingWeather(value: unknown, path = "weather"): LivingWeather {
  const result = parseLivingWeather(value, path);
  decodeSceneWire(validateLivingWeather, value, path);
  return result;
}

export function decodeLivingScene(value: unknown): LivingScene {
  const result = parseLivingScene(value);
  decodeSceneWire(validateLivingScene, value, "scene");
  return result;
}

export function decodeWorldModeState(value: unknown, path = "worldMode"): WorldModeState {
  const result = parseWorldModeState(value, path);
  decodeSceneWire(validateWorldModeState, value, path);
  return result;
}

export function decodeWorldStatus(value: unknown): WorldStatus {
  const result = parseWorldStatus(value);
  if (!validateWorldStatus(value)) {
    const status = value as Record<string, unknown>;
    decodeSceneWire(
      validateWorldStatus,
      {
        ...status,
        feed: result.feed.map((item) => decimalFieldForWire(item, "simTimeMs")),
      },
      "status",
    );
  }
  return result;
}
