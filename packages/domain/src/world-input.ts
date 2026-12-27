// package-export: *

import { decodeOpaqueId, type SimTimeMs } from "@clockgrove/contracts";
import {
  containmentSchema,
  conversationModeSchema,
  lifecycleSchema,
  personalitySchema,
  physicsSchema,
  resourceSchema,
} from "./components/catalog/index.js";
import { decimal, fail, integer, list, object, text, version } from "./decode.js";
import { WORLD_MAX_THINGS } from "./lifecycle/lifecycle.js";
import {
  decodable,
  decodeFields,
  POLICY_FIELDS,
  STATE_FIELDS,
  THING_FIELDS,
} from "./section-list.js";
import {
  type FixedPointVector,
  fixedPoint,
  type SemanticPose,
  type SpatialFrame,
} from "./spatial.js";
import {
  createWorldState,
  validateWorldBehaviorPack,
  type WorldBehaviorPack,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
} from "./world.js";

/** First-slice input, not the complete WorldPackManifest or an installation/genesis receipt. */
export interface WorldScenario {
  readonly pack: WorldBehaviorPack;
  readonly initialState: WorldState;
}

/** The caller hashes the actual canonical scenario input before calling this pure decoder. */
export function decodeWorldScenario(input: unknown, contentHash: string): WorldScenario {
  const root = object(input, ["schemaVersion", "pack", "initialState"], "scenario");
  version(root, "scenario");
  const rawPack = object(
    root.pack,
    ["schemaVersion", "packId", "packVersion", "archetypes", "policy"],
    "pack",
  );
  version(rawPack, "pack");
  const rawPolicy = object(
    rawPack.policy,
    [
      "schemaVersion",
      "version",
      "decisionIntervalMs",
      "hungerPerInterval",
      "wetnessPerInterval",
      "dryingPerInterval",
      "hungerWeight",
      "shelterWeight",
    ],
    "policy",
    decodable(POLICY_FIELDS),
  );
  version(rawPolicy, "policy");
  const policy: WorldBehaviorPolicy = {
    schemaVersion: 1,
    version: text(rawPolicy.version, "policy.version"),
    decisionIntervalMs: decimal(rawPolicy.decisionIntervalMs, "policy.decisionIntervalMs"),
    hungerPerInterval: integer(rawPolicy.hungerPerInterval, "policy.hungerPerInterval"),
    wetnessPerInterval: integer(rawPolicy.wetnessPerInterval, "policy.wetnessPerInterval"),
    dryingPerInterval: integer(rawPolicy.dryingPerInterval, "policy.dryingPerInterval"),
    hungerWeight: integer(rawPolicy.hungerWeight, "policy.hungerWeight"),
    shelterWeight: integer(rawPolicy.shelterWeight, "policy.shelterWeight"),
    ...decodeFields<Partial<WorldBehaviorPolicy>>(POLICY_FIELDS, rawPolicy, "policy"),
  };
  const pack: WorldBehaviorPack = {
    schemaVersion: 1,
    packId: text(rawPack.packId, "pack.packId"),
    packVersion: text(rawPack.packVersion, "pack.packVersion"),
    contentHash,
    archetypes: list(rawPack.archetypes, "pack.archetypes", text),
    policy,
  };
  const raw = object(
    root.initialState,
    [
      "schemaVersion",
      "tenantId",
      "worldId",
      "timelineId",
      "partitionId",
      "revision",
      "simulationTime",
      "weather",
      "spatialFrames",
      "entities",
    ],
    "initialState",
    decodable(STATE_FIELDS),
  );
  version(raw, "initialState");
  const weather = object(raw.weather, ["rainIntensity"], "initialState.weather");
  const initialState: WorldState = {
    schemaVersion: 1,
    tenantId: decodeOpaqueId(raw.tenantId, "TenantId"),
    worldId: decodeOpaqueId(raw.worldId, "WorldId"),
    timelineId: decodeOpaqueId(raw.timelineId, "TimelineId"),
    partitionId: decodeOpaqueId(raw.partitionId, "PartitionId"),
    revision: decimal(raw.revision, "initialState.revision"),
    simulationTime: decimal(raw.simulationTime, "initialState.simulationTime") as SimTimeMs,
    weather: {
      rainIntensity: integer(weather.rainIntensity, "initialState.weather.rainIntensity"),
    },
    ...decodeFields<Partial<WorldState>>(STATE_FIELDS, raw, "initialState"),
    spatialFrames: list(raw.spatialFrames, "initialState.spatialFrames", frame),
    entities: list(raw.entities, "initialState.entities", entity, WORLD_MAX_THINGS),
  };
  validateWorldBehaviorPack(pack);
  return Object.freeze({
    pack: Object.freeze({
      ...pack,
      archetypes: Object.freeze([...pack.archetypes]),
      policy: Object.freeze(policy),
    }),
    initialState: createWorldState(initialState),
  });
}

function frame(input: unknown, path: string): SpatialFrame {
  const raw = object(
    input,
    ["frameId", "version", "dimensions", "unit", "axes", "origin", "gravity"],
    path,
  );
  const unit = object(raw.unit, ["name", "fractionalDigits"], `${path}.unit`);
  const axes = object(raw.axes, ["axes"], `${path}.axes`);
  const gravity = object(raw.gravity, ["kind", "vector"], `${path}.gravity`);
  if (raw.dimensions !== 2 && raw.dimensions !== 3)
    fail(`${path}.dimensions`, "expected two or three dimensions");
  if (gravity.kind !== "constant-vector")
    fail(`${path}.gravity.kind`, "unsupported gravity convention");
  return {
    frameId: decodeOpaqueId(raw.frameId, "SpatialFrameId", `${path}.frameId`),
    version: integer(raw.version, `${path}.version`),
    dimensions: raw.dimensions,
    unit: {
      name: text(unit.name, `${path}.unit.name`),
      fractionalDigits: integer(unit.fractionalDigits, `${path}.unit.fractionalDigits`),
    },
    axes: {
      axes: list(axes.axes, `${path}.axes.axes`, (axis, axisPath) => {
        const declaration = object(axis, ["name", "positiveDirection"], axisPath);
        return {
          name: text(declaration.name, `${axisPath}.name`),
          positiveDirection: text(declaration.positiveDirection, `${axisPath}.positiveDirection`),
        };
      }) as SpatialFrame["axes"]["axes"],
    },
    origin: coordinates(raw.origin, `${path}.origin`),
    gravity: {
      kind: "constant-vector",
      vector: coordinates(gravity.vector, `${path}.gravity.vector`),
    },
  };
}

function entity(input: unknown, path: string): WorldEntity {
  const raw = object(input, ["objectId", "spaceId", "archetypeId", "pose"], path, [
    "blockingRadius",
    "needs",
    "shelter",
    "weatherProtection",
    "personality",
    "physics",
    "conversationMode",
    "scriptedConversationLines",
    "locationId",
    "containment",
    "resource",
    "lifecycle",
    ...decodable(THING_FIELDS),
  ]);
  const conversation =
    raw.conversationMode === undefined && raw.scriptedConversationLines === undefined
      ? undefined
      : conversationModeSchema.parse({
          mode: raw.conversationMode,
          ...(raw.scriptedConversationLines === undefined
            ? {}
            : { scriptedLines: raw.scriptedConversationLines }),
        });
  const pose = object(raw.pose, ["frameId", "frameVersion", "coordinates"], `${path}.pose`);
  const result: WorldEntity = {
    objectId: decodeOpaqueId(raw.objectId, "ObjectId", `${path}.objectId`),
    spaceId: decodeOpaqueId(raw.spaceId, "SpaceId", `${path}.spaceId`),
    archetypeId: text(raw.archetypeId, `${path}.archetypeId`),
    pose: {
      frameId: decodeOpaqueId(pose.frameId, "SpatialFrameId", `${path}.pose.frameId`),
      frameVersion: integer(pose.frameVersion, `${path}.pose.frameVersion`),
      coordinates: coordinates(pose.coordinates, `${path}.pose.coordinates`),
    } satisfies SemanticPose,
    ...(raw.blockingRadius === undefined
      ? {}
      : { blockingRadius: fixedPoint(decimal(raw.blockingRadius, `${path}.blockingRadius`)) }),
    ...(conversation === undefined
      ? {}
      : {
          conversationMode: conversation.mode,
          ...(conversation.scriptedLines === undefined
            ? {}
            : { scriptedConversationLines: conversation.scriptedLines }),
        }),
    ...(raw.locationId === undefined
      ? {}
      : { locationId: decodeOpaqueId(raw.locationId, "ObjectId", `${path}.locationId`) }),
    ...(raw.containment === undefined
      ? {}
      : { containment: containmentSchema.parse(raw.containment) }),
    ...(raw.resource === undefined ? {} : { resource: resourceSchema.parse(raw.resource) }),
    ...(raw.personality === undefined
      ? {}
      : { personality: personalitySchema.parse(raw.personality) }),
    ...(raw.physics === undefined ? {} : { physics: physicsSchema.parse(raw.physics) }),
    ...(raw.lifecycle === undefined ? {} : { lifecycle: lifecycleSchema.parse(raw.lifecycle) }),
    ...(raw.needs === undefined ? {} : { needs: needs(raw.needs, `${path}.needs`) }),
    ...(raw.shelter === undefined ? {} : { shelter: shelter(raw.shelter, `${path}.shelter`) }),
    ...(raw.weatherProtection === undefined
      ? {}
      : {
          weatherProtection: weatherProtection(raw.weatherProtection, `${path}.weatherProtection`),
        }),
    ...decodeFields<Partial<WorldEntity>>(THING_FIELDS, raw, path),
  };
  return result;
}

function needs(input: unknown, path: string): NonNullable<WorldEntity["needs"]> {
  const raw = object(
    input,
    ["hunger", "wetness", "integratedAt", "hungerRemainder", "wetnessRemainder"],
    path,
  );
  return {
    hunger: integer(raw.hunger, `${path}.hunger`),
    wetness: integer(raw.wetness, `${path}.wetness`),
    integratedAt: decimal(raw.integratedAt, `${path}.integratedAt`) as SimTimeMs,
    hungerRemainder: decimal(raw.hungerRemainder, `${path}.hungerRemainder`),
    wetnessRemainder: decimal(raw.wetnessRemainder, `${path}.wetnessRemainder`),
  };
}

function shelter(input: unknown, path: string): NonNullable<WorldEntity["shelter"]> {
  const raw = object(input, ["rainProtection"], path, ["coverRadius"]);
  return {
    rainProtection: integer(raw.rainProtection, `${path}.rainProtection`),
    ...(raw.coverRadius === undefined
      ? {}
      : { coverRadius: decimal(raw.coverRadius, `${path}.coverRadius`) }),
  };
}

function weatherProtection(
  input: unknown,
  path: string,
): NonNullable<WorldEntity["weatherProtection"]> {
  const raw = object(input, ["rainProtection"], path);
  return { rainProtection: integer(raw.rainProtection, `${path}.rainProtection`) };
}

function coordinates(input: unknown, path: string): FixedPointVector<2 | 3> {
  return list(input, path, (value, valuePath) =>
    fixedPoint(decimal(value, valuePath)),
  ) as FixedPointVector<2 | 3>;
}
