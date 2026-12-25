import { ContractDecodeError, decodeOpaqueId, type SimTimeMs } from "@clockgrove/contracts";
import { z } from "zod";
import { type AmountsPolicy, individualSchema } from "./amounts.js";
import type { ThingWant } from "./belief-acts.js";
import { validateBoundaryExchangeState, validateBoundaryExchanges } from "./boundary-exchange.js";
import { decodePreviewSeedStock } from "./changesets/physical.js";
import { validateWorldClaims } from "./claims.js";
import {
  containmentSchema,
  conversationModeSchema,
  lifecycleSchema,
  personalitySchema,
  physicsSchema,
  resourceSchema,
} from "./components/catalog/index.js";
import {
  validateConfrontationMemories,
  validateConfrontationState,
  validateConfrontations,
} from "./confrontation.js";
import type { EcologyPolicy, EcologyState } from "./ecology/ecology.js";
import type { EnvironmentPolicy, EnvironmentState } from "./environment/environment.js";
import {
  LIFECYCLE_POLICY_VERSION,
  type LifecycleKind,
  type LifecyclePolicy,
  type LifecycleSeasonalHook,
  type LifecycleState,
} from "./lifecycle/lifecycle.js";
import { validatePlaceDeclarations } from "./places.js";
import type { PlotState, PlotsPolicy } from "./plots.js";
import { validateWorldPromises } from "./promises.js";
import {
  type FixedPointVector,
  fixedPoint,
  type SemanticPose,
  type SpatialFrame,
} from "./spatial.js";
import {
  type SurfaceCarried,
  type SurfaceChannel,
  type SurfaceEffect,
  type SurfaceMark,
  type SurfaceModality,
  type SurfacePolicy,
  type SurfaceState,
  type SurfaceZone,
  validateSurfacePolicy,
  validateSurfaceState,
} from "./surface.js";
import type { TradeOffer, TradingPolicy } from "./trades.js";
import {
  AMBIGUITY_DECLARATION_VERSION,
  type AmbiguityCondition,
  type AmbiguityDeclaration,
  type DecisionPointDeclaration,
  type DecisionPointsDeclaration,
  type RoutineRepertoire,
  type ScriptedCognitionState,
  type UtilityPolicy,
} from "./utility/utility.js";
import type { WellbeingPolicy, WellbeingState } from "./wellbeing/wellbeing.js";
import type { WorkPolicy } from "./work.js";
import {
  createWorldState,
  useConditionSchema,
  validateWorldBehaviorPack,
  type WorldBehaviorPack,
  type WorldBehaviorPolicy,
  type WorldEntity,
  type WorldState,
} from "./world.js";
import { parseProcessCommand, type WorldProcess, type WorldProcessState } from "./world-process.js";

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
    [
      "environment",
      "ecology",
      "wellbeing",
      "utility",
      "lifecycle",
      "processes",
      "boundaryExchanges",
      "plots",
      "trading",
      "amounts",
      "confrontations",
      "resourceAccess",
      "previewSeedStock",
      "surfaces",
      "places",
    ],
  );
  version(rawPolicy, "policy");
  if (rawPolicy.boundaryExchanges !== undefined)
    validateBoundaryExchanges(rawPolicy.boundaryExchanges);
  if (rawPolicy.confrontations !== undefined) validateConfrontations(rawPolicy.confrontations);
  if (rawPolicy.places !== undefined) validatePlaceDeclarations(rawPolicy.places);
  const policy: WorldBehaviorPolicy = {
    ...(rawPolicy.places === undefined ? {} : { places: rawPolicy.places }),
    ...(rawPolicy.resourceAccess === undefined
      ? {}
      : {
          resourceAccess: list(rawPolicy.resourceAccess, "policy.resourceAccess", (value, at) => {
            const raw = object(value, ["objectId", "mode"], at);
            if (raw.mode !== "share" && raw.mode !== "compete")
              throw new ContractDecodeError(`${at}.mode`, "expected share or compete");
            return { objectId: text(raw.objectId, `${at}.objectId`), mode: raw.mode };
          }),
        }),
    ...(rawPolicy.confrontations === undefined ? {} : { confrontations: rawPolicy.confrontations }),
    ...(rawPolicy.previewSeedStock === undefined
      ? {}
      : { previewSeedStock: decodePreviewSeedStock(rawPolicy.previewSeedStock) }),
    ...(rawPolicy.boundaryExchanges === undefined
      ? {}
      : { boundaryExchanges: rawPolicy.boundaryExchanges }),
    ...(rawPolicy.plots === undefined ? {} : { plots: rawPolicy.plots as PlotsPolicy }),
    ...(rawPolicy.trading === undefined ? {} : { trading: rawPolicy.trading as TradingPolicy }),
    ...(rawPolicy.amounts === undefined ? {} : { amounts: rawPolicy.amounts as AmountsPolicy }),
    schemaVersion: 1,
    version: text(rawPolicy.version, "policy.version"),
    ...(rawPolicy.processes === undefined
      ? {}
      : {
          processes: list(rawPolicy.processes, "policy.processes", (value, at): WorldProcess => {
            const raw = object(
              value,
              ["id", "principalId", "firstAtMs", "periodMs", "command"],
              at,
            );
            const command = object(raw.command, ["type", "payload"], `${at}.command`);
            const parsed = parseProcessCommand(command, (part) => {
              throw new ContractDecodeError(`${at}.command.${part}`, "invalid process command");
            });
            return {
              id: text(raw.id, `${at}.id`),
              principalId: decodeOpaqueId(raw.principalId, "PrincipalId", `${at}.principalId`),
              firstAtMs: decimal(raw.firstAtMs, `${at}.firstAtMs`),
              periodMs: decimal(raw.periodMs, `${at}.periodMs`),
              command: parsed,
            };
          }),
        }),
    decisionIntervalMs: decimal(rawPolicy.decisionIntervalMs, "policy.decisionIntervalMs"),
    hungerPerInterval: integer(rawPolicy.hungerPerInterval, "policy.hungerPerInterval"),
    wetnessPerInterval: integer(rawPolicy.wetnessPerInterval, "policy.wetnessPerInterval"),
    dryingPerInterval: integer(rawPolicy.dryingPerInterval, "policy.dryingPerInterval"),
    hungerWeight: integer(rawPolicy.hungerWeight, "policy.hungerWeight"),
    shelterWeight: integer(rawPolicy.shelterWeight, "policy.shelterWeight"),
    ...(rawPolicy.environment === undefined
      ? {}
      : { environment: environmentPolicy(rawPolicy.environment, "policy.environment") }),
    ...(rawPolicy.ecology === undefined
      ? {}
      : { ecology: ecologyPolicy(rawPolicy.ecology, "policy.ecology") }),
    ...(rawPolicy.wellbeing === undefined
      ? {}
      : { wellbeing: wellbeingPolicy(rawPolicy.wellbeing, "policy.wellbeing") }),
    ...(rawPolicy.utility === undefined
      ? {}
      : { utility: utilityPolicy(rawPolicy.utility, "policy.utility") }),
    ...(rawPolicy.lifecycle === undefined
      ? {}
      : { lifecycle: lifecyclePolicy(rawPolicy.lifecycle, "policy.lifecycle") }),
    ...(rawPolicy.surfaces === undefined
      ? {}
      : { surfaces: surfacePolicy(rawPolicy.surfaces, "policy.surfaces") }),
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
    [
      "environment",
      "ecology",
      "wellbeing",
      "scriptedCognition",
      "confrontations",
      "confrontationMemories",
      "promises",
      "lifecycle",
      "processes",
      "boundaryExchanges",
      "plots",
      "claims",
      "trades",
      "surfaces",
    ],
  );
  version(raw, "initialState");
  const weather = object(raw.weather, ["rainIntensity"], "initialState.weather");
  if (raw.boundaryExchanges !== undefined) validateBoundaryExchangeState(raw.boundaryExchanges);
  if (raw.confrontations !== undefined) validateConfrontationState(raw.confrontations);
  if (raw.confrontationMemories !== undefined)
    validateConfrontationMemories(raw.confrontationMemories);
  const promises =
    raw.promises === undefined
      ? undefined
      : list(raw.promises, "initialState.promises", (input, at) => {
          const entry = object(
            input,
            ["promiseId", "promisorId", "recipientId", "text", "createdAt", "deadline"],
            at,
            ["task"],
          );
          return {
            ...entry,
            createdAt: decimal(entry.createdAt, `${at}.createdAt`) as SimTimeMs,
            deadline: decimal(entry.deadline, `${at}.deadline`) as SimTimeMs,
          };
        });
  if (promises !== undefined) validateWorldPromises(promises);
  const claims =
    raw.claims === undefined
      ? undefined
      : list(raw.claims, "initialState.claims", (input, at) => {
          const entry = object(
            input,
            ["place", "id", "tendedAt", "tendedBy", "act", "warnAt", "deadline", "standing"],
            at,
          );
          const time = (key: string) => decimal(entry[key], `${at}.${key}`);
          return {
            ...entry,
            tendedAt: time("tendedAt"),
            warnAt: time("warnAt"),
            deadline: time("deadline"),
          };
        });
  if (claims !== undefined) validateWorldClaims(claims);
  const initialState: WorldState = {
    ...(claims === undefined ? {} : { claims }),
    ...(promises === undefined ? {} : { promises }),
    ...(raw.confrontations === undefined ? {} : { confrontations: raw.confrontations }),
    ...(raw.confrontationMemories === undefined
      ? {}
      : { confrontationMemories: raw.confrontationMemories }),
    ...(raw.boundaryExchanges === undefined ? {} : { boundaryExchanges: raw.boundaryExchanges }),
    ...(raw.plots === undefined ? {} : { plots: raw.plots as readonly PlotState[] }),
    ...(raw.trades === undefined ? {} : { trades: raw.trades as readonly TradeOffer[] }),
    schemaVersion: 1,
    ...(raw.surfaces === undefined
      ? {}
      : { surfaces: surfaceState(raw.surfaces, "initialState.surfaces") }),
    ...(raw.processes === undefined
      ? {}
      : {
          processes: list(
            raw.processes,
            "initialState.processes",
            (value, at): WorldProcessState => {
              const entry = object(value, ["processId", "nextAt"], at);
              return {
                processId: text(entry.processId, `${at}.processId`),
                nextAt:
                  entry.nextAt === null
                    ? null
                    : (decimal(entry.nextAt, `${at}.nextAt`) as SimTimeMs),
              };
            },
          ),
        }),
    tenantId: decodeOpaqueId(raw.tenantId, "TenantId"),
    worldId: decodeOpaqueId(raw.worldId, "WorldId"),
    timelineId: decodeOpaqueId(raw.timelineId, "TimelineId"),
    partitionId: decodeOpaqueId(raw.partitionId, "PartitionId"),
    revision: decimal(raw.revision, "initialState.revision"),
    simulationTime: decimal(raw.simulationTime, "initialState.simulationTime") as SimTimeMs,
    weather: {
      rainIntensity: integer(weather.rainIntensity, "initialState.weather.rainIntensity"),
    },
    ...(raw.environment === undefined
      ? {}
      : { environment: environmentState(raw.environment, "initialState.environment") }),
    ...(raw.ecology === undefined
      ? {}
      : { ecology: ecologyState(raw.ecology, "initialState.ecology") }),
    ...(raw.wellbeing === undefined
      ? {}
      : { wellbeing: wellbeingState(raw.wellbeing, "initialState.wellbeing") }),
    ...(raw.scriptedCognition === undefined
      ? {}
      : {
          scriptedCognition: scriptedCognitionState(
            raw.scriptedCognition,
            "initialState.scriptedCognition",
          ),
        }),
    ...(raw.lifecycle === undefined
      ? {}
      : { lifecycle: lifecycleState(raw.lifecycle, "initialState.lifecycle") }),
    spatialFrames: list(raw.spatialFrames, "initialState.spatialFrames", frame),
    entities: list(raw.entities, "initialState.entities", entity),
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

function environmentPolicy(input: unknown, path: string): EnvironmentPolicy {
  const raw = object(
    input,
    [
      "schemaVersion",
      "dayLengthMs",
      "phases",
      "weatherSegments",
      "wetThreshold",
      "discomfortThreshold",
    ],
    path,
    ["shelterReflexThreshold"],
  );
  version(raw, path);
  return {
    schemaVersion: 1,
    dayLengthMs: decimal(raw.dayLengthMs, `${path}.dayLengthMs`),
    phases: list(raw.phases, `${path}.phases`, (value, at) => {
      const phase = object(value, ["name", "startMs", "lightBand"], at);
      return {
        name: text(phase.name, `${at}.name`),
        startMs: decimal(phase.startMs, `${at}.startMs`),
        lightBand: text(phase.lightBand, `${at}.lightBand`),
      };
    }),
    weatherSegments: list(raw.weatherSegments, `${path}.weatherSegments`, (value, at) => {
      const segment = object(value, ["durationMs", "rainIntensity", "temperatureBand"], at);
      return {
        durationMs: decimal(segment.durationMs, `${at}.durationMs`),
        rainIntensity: integer(segment.rainIntensity, `${at}.rainIntensity`),
        temperatureBand: text(segment.temperatureBand, `${at}.temperatureBand`),
      };
    }),
    wetThreshold: integer(raw.wetThreshold, `${path}.wetThreshold`),
    discomfortThreshold: integer(raw.discomfortThreshold, `${path}.discomfortThreshold`),
    ...(raw.shelterReflexThreshold === undefined
      ? {}
      : {
          shelterReflexThreshold: integer(
            raw.shelterReflexThreshold,
            `${path}.shelterReflexThreshold`,
          ),
        }),
  };
}

function environmentState(input: unknown, path: string): EnvironmentState {
  const raw = object(
    input,
    [
      "phase",
      "lightBand",
      "nextPhaseBoundary",
      "segmentIndex",
      "temperatureBand",
      "nextWeatherBoundary",
    ],
    path,
  );
  return {
    phase: text(raw.phase, `${path}.phase`),
    lightBand: text(raw.lightBand, `${path}.lightBand`),
    nextPhaseBoundary: decimal(raw.nextPhaseBoundary, `${path}.nextPhaseBoundary`) as SimTimeMs,
    segmentIndex: integer(raw.segmentIndex, `${path}.segmentIndex`),
    temperatureBand: text(raw.temperatureBand, `${path}.temperatureBand`),
    nextWeatherBoundary: decimal(
      raw.nextWeatherBoundary,
      `${path}.nextWeatherBoundary`,
    ) as SimTimeMs,
  };
}

function ecologyPolicy(input: unknown, path: string): EcologyPolicy {
  const raw = object(input, ["schemaVersion", "perishables", "plants"], path, ["waterHolders"]);
  version(raw, path);
  return {
    schemaVersion: 1,
    ...(raw.waterHolders === undefined
      ? {}
      : {
          waterHolders: list(raw.waterHolders, `${path}.waterHolders`, (value, at) => {
            const holder = object(
              value,
              ["objectId", "capacity", "catchment", "evaporationPerHour"],
              at,
            );
            return {
              objectId: decodeOpaqueId(holder.objectId, "ObjectId", `${at}.objectId`),
              capacity: integer(holder.capacity, `${at}.capacity`),
              catchment: integer(holder.catchment, `${at}.catchment`),
              evaporationPerHour: integer(holder.evaporationPerHour, `${at}.evaporationPerHour`),
            };
          }),
        }),
    perishables: list(raw.perishables, `${path}.perishables`, (value, at) => {
      const holder = object(value, ["objectId", "shelfLifeMs"], at);
      return {
        objectId: decodeOpaqueId(holder.objectId, "ObjectId", `${at}.objectId`),
        shelfLifeMs: decimal(holder.shelfLifeMs, `${at}.shelfLifeMs`),
      };
    }),
    plants: list(raw.plants, `${path}.plants`, (value, at) => {
      const plant = object(value, ["objectId", "growingLightBands", "stages"], at);
      return {
        objectId: decodeOpaqueId(plant.objectId, "ObjectId", `${at}.objectId`),
        growingLightBands: list(plant.growingLightBands, `${at}.growingLightBands`, text),
        stages: list(plant.stages, `${at}.stages`, (stageValue, stageAt) => {
          const stage = object(stageValue, ["name", "thresholdMs"], stageAt, ["yield", "spoils"]);
          const yieldPolicy =
            stage.yield === undefined
              ? undefined
              : object(stage.yield, ["quantity"], `${stageAt}.yield`);
          return {
            name: text(stage.name, `${stageAt}.name`),
            thresholdMs: decimal(stage.thresholdMs, `${stageAt}.thresholdMs`),
            ...(yieldPolicy === undefined
              ? {}
              : {
                  yield: { quantity: integer(yieldPolicy.quantity, `${stageAt}.yield.quantity`) },
                }),
            ...(stage.spoils === undefined ? {} : { spoils: stage.spoils as true }),
          };
        }),
      };
    }),
  };
}

function ecologyState(input: unknown, path: string): EcologyState {
  const raw = object(input, ["perishables", "plants"], path, ["waterHolders"]);
  return {
    ...(raw.waterHolders === undefined
      ? {}
      : {
          waterHolders: list(raw.waterHolders, `${path}.waterHolders`, (value, at) => {
            const entry = object(
              value,
              ["objectId", "collectionRemainder", "evaporationRemainder", "integratedAt"],
              at,
            );
            return {
              objectId: decodeOpaqueId(entry.objectId, "ObjectId", `${at}.objectId`),
              collectionRemainder: decimal(entry.collectionRemainder, `${at}.collectionRemainder`),
              evaporationRemainder: decimal(
                entry.evaporationRemainder,
                `${at}.evaporationRemainder`,
              ),
              integratedAt: decimal(entry.integratedAt, `${at}.integratedAt`) as SimTimeMs,
            };
          }),
        }),
    perishables: list(raw.perishables, `${path}.perishables`, (value, at) => {
      const holder = object(value, ["objectId", "arrivedAt"], at);
      return {
        objectId: decodeOpaqueId(holder.objectId, "ObjectId", `${at}.objectId`),
        arrivedAt:
          holder.arrivedAt === null
            ? null
            : (decimal(holder.arrivedAt, `${at}.arrivedAt`) as SimTimeMs),
      };
    }),
    plants: list(raw.plants, `${path}.plants`, (value, at) => {
      const plant = object(
        value,
        ["objectId", "stage", "growingMs", "wetness", "wetnessRemainder", "integratedAt"],
        at,
      );
      return {
        objectId: decodeOpaqueId(plant.objectId, "ObjectId", `${at}.objectId`),
        stage: integer(plant.stage, `${at}.stage`),
        growingMs: decimal(plant.growingMs, `${at}.growingMs`),
        wetness: integer(plant.wetness, `${at}.wetness`),
        wetnessRemainder: decimal(plant.wetnessRemainder, `${at}.wetnessRemainder`),
        integratedAt: decimal(plant.integratedAt, `${at}.integratedAt`) as SimTimeMs,
      };
    }),
  };
}

function wellbeingPolicy(input: unknown, path: string): WellbeingPolicy {
  const raw = object(
    input,
    [
      "schemaVersion",
      "thirstPerInterval",
      "healthLossPerInterval",
      "healthRecoveryPerInterval",
      "urgentHunger",
      "urgentThirst",
      "criticalHealth",
    ],
    path,
  );
  version(raw, path);
  return {
    schemaVersion: 1,
    thirstPerInterval: integer(raw.thirstPerInterval, `${path}.thirstPerInterval`),
    healthLossPerInterval: integer(raw.healthLossPerInterval, `${path}.healthLossPerInterval`),
    healthRecoveryPerInterval: integer(
      raw.healthRecoveryPerInterval,
      `${path}.healthRecoveryPerInterval`,
    ),
    urgentHunger: integer(raw.urgentHunger, `${path}.urgentHunger`),
    urgentThirst: integer(raw.urgentThirst, `${path}.urgentThirst`),
    criticalHealth: integer(raw.criticalHealth, `${path}.criticalHealth`),
  };
}

function wellbeingState(input: unknown, path: string): WellbeingState {
  const raw = object(input, ["entries"], path);
  return {
    entries: list(raw.entries, `${path}.entries`, (value, at) => {
      const entry = object(
        value,
        [
          "objectId",
          "thirst",
          "thirstRemainder",
          "health",
          "healthRemainder",
          "comfort",
          "integratedAt",
        ],
        at,
      );
      if (entry.comfort !== "comfortable" && entry.comfort !== "uncomfortable")
        fail(`${at}.comfort`, "expected comfortable or uncomfortable");
      return {
        objectId: decodeOpaqueId(entry.objectId, "ObjectId", `${at}.objectId`),
        thirst: integer(entry.thirst, `${at}.thirst`),
        thirstRemainder: decimal(entry.thirstRemainder, `${at}.thirstRemainder`),
        health: integer(entry.health, `${at}.health`),
        healthRemainder: decimal(entry.healthRemainder, `${at}.healthRemainder`),
        comfort: entry.comfort,
        integratedAt: decimal(entry.integratedAt, `${at}.integratedAt`) as SimTimeMs,
      };
    }),
  };
}

const LIFECYCLE_KIND_KEYS = [
  "stages",
  "lifespanMs",
  "deathHealth",
  "reproduction",
  "successorRule",
];

function lifecyclePolicy(input: unknown, path: string): LifecyclePolicy {
  // The version first: a retired single-kind record is refused for its version, not its fields.
  const raw = object(input, ["schemaVersion"], path, ["kinds", ...LIFECYCLE_KIND_KEYS, "seasonal"]);
  if (raw.schemaVersion !== LIFECYCLE_POLICY_VERSION)
    fail(`${path}.schemaVersion`, "unsupported schema version");
  object(input, ["schemaVersion", "kinds"], path);
  return {
    schemaVersion: LIFECYCLE_POLICY_VERSION,
    kinds: list(raw.kinds, `${path}.kinds`, (value, at) => {
      const kind = object(value, [...LIFECYCLE_KIND_KEYS, "archetypes"], at, ["seasonal"]);
      return {
        archetypes: list(kind.archetypes, `${at}.archetypes`, text),
        ...lifecycleKind(kind, at),
      };
    }),
  };
}

function lifecycleKind(raw: Record<string, unknown>, path: string): LifecycleKind {
  const reproduction = object(
    raw.reproduction,
    [
      "fertileStages",
      "conceptionIntervalMs",
      "conceptionChance",
      "coParent",
      "gestationMs",
      "gestationMilestones",
      "cooldownMs",
      "maxPopulation",
    ],
    `${path}.reproduction`,
  );
  if (reproduction.coParent !== "required" && reproduction.coParent !== "none")
    fail(`${path}.reproduction.coParent`, "expected required or none");
  const seasonalRaw = raw.seasonal;
  let seasonal: LifecycleSeasonalHook | undefined;
  if (seasonalRaw !== undefined) {
    const hook = object(
      seasonalRaw,
      ["schemaVersion", "yearLengthMs", "seasons", "conceptionSeasons"],
      `${path}.seasonal`,
    );
    version(hook, `${path}.seasonal`);
    seasonal = {
      schemaVersion: 1,
      yearLengthMs: decimal(hook.yearLengthMs, `${path}.seasonal.yearLengthMs`),
      seasons: list(hook.seasons, `${path}.seasonal.seasons`, (value, at) => {
        const season = object(value, ["name", "startMs"], at);
        return {
          name: text(season.name, `${at}.name`),
          startMs: decimal(season.startMs, `${at}.startMs`),
        };
      }),
      conceptionSeasons: list(hook.conceptionSeasons, `${path}.seasonal.conceptionSeasons`, text),
    };
  }
  if (raw.successorRule !== null) text(raw.successorRule, `${path}.successorRule`);
  return {
    stages: list(raw.stages, `${path}.stages`, (value, at) => {
      const stage = object(value, ["name", "startsAtAgeMs"], at);
      return {
        name: text(stage.name, `${at}.name`),
        startsAtAgeMs: decimal(stage.startsAtAgeMs, `${at}.startsAtAgeMs`),
      };
    }),
    lifespanMs: decimal(raw.lifespanMs, `${path}.lifespanMs`),
    deathHealth: integer(raw.deathHealth, `${path}.deathHealth`),
    reproduction: {
      fertileStages: list(reproduction.fertileStages, `${path}.reproduction.fertileStages`, text),
      conceptionIntervalMs: decimal(
        reproduction.conceptionIntervalMs,
        `${path}.reproduction.conceptionIntervalMs`,
      ),
      conceptionChance: integer(
        reproduction.conceptionChance,
        `${path}.reproduction.conceptionChance`,
      ),
      coParent: reproduction.coParent,
      gestationMs: decimal(reproduction.gestationMs, `${path}.reproduction.gestationMs`),
      gestationMilestones: list(
        reproduction.gestationMilestones,
        `${path}.reproduction.gestationMilestones`,
        (value, at) => {
          const milestone = object(value, ["name", "atMs"], at);
          return {
            name: text(milestone.name, `${at}.name`),
            atMs: decimal(milestone.atMs, `${at}.atMs`),
          };
        },
      ),
      cooldownMs: decimal(reproduction.cooldownMs, `${path}.reproduction.cooldownMs`),
      maxPopulation: integer(reproduction.maxPopulation, `${path}.reproduction.maxPopulation`),
    },
    successorRule: raw.successorRule as string | null,
    ...(seasonal === undefined ? {} : { seasonal }),
  };
}

function lifecycleState(input: unknown, path: string): LifecycleState {
  const raw = object(input, ["households", "entries"], path);
  const byText = (left: string, right: string): number =>
    left === right ? 0 : left < right ? -1 : 1;
  const decoded = {
    households: list(raw.households, `${path}.households`, text),
    entries: list(raw.entries, `${path}.entries`, (value, at) => {
      const entry = object(
        value,
        [
          "objectId",
          "householdId",
          "parentIds",
          "generation",
          "bornAt",
          "stageIndex",
          "conceptions",
          "lastBirthAt",
          "gestation",
          "death",
        ],
        at,
      );
      const gestation =
        entry.gestation === null
          ? null
          : (() => {
              const record = object(
                entry.gestation,
                ["conceivedAt", "dueAt", "coParentId", "childId", "milestoneIndex"],
                `${at}.gestation`,
              );
              return {
                conceivedAt: decimal(
                  record.conceivedAt,
                  `${at}.gestation.conceivedAt`,
                ) as SimTimeMs,
                dueAt: decimal(record.dueAt, `${at}.gestation.dueAt`) as SimTimeMs,
                coParentId:
                  record.coParentId === null
                    ? null
                    : decodeOpaqueId(record.coParentId, "ObjectId", `${at}.gestation.coParentId`),
                childId: decodeOpaqueId(record.childId, "ObjectId", `${at}.gestation.childId`),
                milestoneIndex: integer(record.milestoneIndex, `${at}.gestation.milestoneIndex`),
              };
            })();
      const death =
        entry.death === null
          ? null
          : (() => {
              const record = object(entry.death, ["diedAt", "cause"], `${at}.death`, [
                "authoredSuccessorRule",
              ]);
              if (record.cause !== "lifespan" && record.cause !== "health")
                fail(`${at}.death.cause`, "expected lifespan or health");
              return {
                diedAt: decimal(record.diedAt, `${at}.death.diedAt`) as SimTimeMs,
                cause: record.cause as "lifespan" | "health",
                ...(record.authoredSuccessorRule !== undefined
                  ? {
                      authoredSuccessorRule:
                        record.authoredSuccessorRule === null
                          ? null
                          : text(record.authoredSuccessorRule, `${at}.death.authoredSuccessorRule`),
                    }
                  : {}),
              };
            })();
      return {
        objectId: decodeOpaqueId(entry.objectId, "ObjectId", `${at}.objectId`),
        householdId: text(entry.householdId, `${at}.householdId`),
        parentIds: list(entry.parentIds, `${at}.parentIds`, (id, idAt) =>
          decodeOpaqueId(id, "ObjectId", idAt),
        ),
        generation: integer(entry.generation, `${at}.generation`),
        bornAt: decimal(entry.bornAt, `${at}.bornAt`),
        stageIndex: integer(entry.stageIndex, `${at}.stageIndex`),
        conceptions: integer(entry.conceptions, `${at}.conceptions`),
        lastBirthAt:
          entry.lastBirthAt === null
            ? null
            : (decimal(entry.lastBirthAt, `${at}.lastBirthAt`) as SimTimeMs),
        gestation,
        death,
      };
    }),
  };
  // Input order is not meaningful: the record is canonicalized by id (duplicates stay and are refused).
  return {
    households: [...decoded.households].sort(byText),
    entries: [...decoded.entries].sort((left, right) => byText(left.objectId, right.objectId)),
  } as LifecycleState;
}

function surfacePolicy(input: unknown, path: string): SurfacePolicy {
  const raw = object(
    input,
    ["schemaVersion", "budgets", "channels", "zones", "interactions"],
    path,
    ["senses"],
  );
  version(raw, path);
  const budgets = object(raw.budgets, ["zones", "marksPerZone"], `${path}.budgets`);
  const policy: SurfacePolicy = {
    schemaVersion: 1,
    budgets: {
      zones: integer(budgets.zones, `${path}.budgets.zones`),
      marksPerZone: integer(budgets.marksPerZone, `${path}.budgets.marksPerZone`),
    },
    channels: list(raw.channels, `${path}.channels`, (value, at): SurfaceChannel => {
      const channel = object(value, ["id", "max", "carried", "bands", "recovery"], at);
      const recovery = object(channel.recovery, ["driver"], `${at}.recovery`, [
        "amount",
        "periodMs",
        "lightBands",
      ]);
      if (typeof channel.carried !== "boolean") fail(`${at}.carried`, "expected a boolean");
      return {
        id: text(channel.id, `${at}.id`),
        max: integer(channel.max, `${at}.max`),
        carried: channel.carried,
        bands: list(channel.bands, `${at}.bands`, (band, bandAt) => {
          const raw = object(band, ["name", "min", "max"], bandAt, ["senses"]);
          return {
            name: text(raw.name, `${bandAt}.name`),
            min: integer(raw.min, `${bandAt}.min`),
            max: integer(raw.max, `${bandAt}.max`),
            ...(raw.senses === undefined
              ? {}
              : { senses: list(raw.senses, `${bandAt}.senses`, text) as SurfaceModality[] }),
          };
        }),
        recovery:
          recovery.driver === "time" || recovery.driver === "rain"
            ? {
                driver: recovery.driver,
                amount: integer(recovery.amount, `${at}.recovery.amount`),
                periodMs: decimal(recovery.periodMs, `${at}.recovery.periodMs`),
              }
            : recovery.driver === "growth"
              ? {
                  driver: "growth",
                  amount: integer(recovery.amount, `${at}.recovery.amount`),
                  periodMs: decimal(recovery.periodMs, `${at}.recovery.periodMs`),
                  lightBands: list(recovery.lightBands, `${at}.recovery.lightBands`, text),
                }
              : { driver: "none" },
      };
    }),
    zones: list(raw.zones, `${path}.zones`, (value, at): SurfaceZone => {
      const zone = object(value, ["id", "host", "channels", "markCapacity"], at, ["traffic"]);
      const host = object(zone.host, ["kind"], `${at}.host`, ["objectId", "regionId"]);
      return {
        id: text(zone.id, `${at}.id`),
        host:
          host.kind === "object"
            ? {
                kind: "object",
                objectId: decodeOpaqueId(host.objectId, "ObjectId", `${at}.host.objectId`),
              }
            : { kind: "region", regionId: text(host.regionId, `${at}.host.regionId`) },
        channels: list(zone.channels, `${at}.channels`, (entry, entryAt) => {
          const raw = object(entry, ["channel", "initial"], entryAt);
          return {
            channel: text(raw.channel, `${entryAt}.channel`),
            initial: integer(raw.initial, `${entryAt}.initial`),
          };
        }),
        markCapacity: integer(zone.markCapacity, `${at}.markCapacity`),
        ...(zone.traffic === undefined ? {} : { traffic: text(zone.traffic, `${at}.traffic`) }),
      };
    }),
    interactions: list(raw.interactions, `${path}.interactions`, (value, at) => {
      const interaction = object(value, ["id", "effects", "leavesMark"], at);
      if (typeof interaction.leavesMark !== "boolean")
        fail(`${at}.leavesMark`, "expected a boolean");
      return {
        id: text(interaction.id, `${at}.id`),
        leavesMark: interaction.leavesMark,
        effects: list(interaction.effects, `${at}.effects`, (effect, effectAt): SurfaceEffect => {
          const raw = object(effect, ["channel", "kind", "amount"], effectAt);
          if (raw.kind !== "add" && raw.kind !== "pickup" && raw.kind !== "deposit")
            fail(`${effectAt}.kind`, "expected add, pickup or deposit");
          return {
            channel: text(raw.channel, `${effectAt}.channel`),
            kind: raw.kind,
            amount: integer(raw.amount, `${effectAt}.amount`),
          };
        }),
      };
    }),
    ...(raw.senses === undefined
      ? {}
      : {
          senses: list(raw.senses, `${path}.senses`, (value, at) => {
            const entry = object(value, ["archetypeId", "modalities"], at);
            return {
              archetypeId: text(entry.archetypeId, `${at}.archetypeId`),
              modalities: list(entry.modalities, `${at}.modalities`, text) as SurfaceModality[],
            };
          }),
        }),
  };
  validateSurfacePolicy(policy);
  return policy;
}

function surfaceMark(input: unknown, path: string): SurfaceMark {
  const raw = object(input, ["actorId", "interactionId", "at", "intensity", "point"], path);
  const point = object(raw.point, ["u", "v"], `${path}.point`);
  return {
    actorId: decodeOpaqueId(raw.actorId, "ObjectId", `${path}.actorId`),
    interactionId: text(raw.interactionId, `${path}.interactionId`),
    at: decimal(raw.at, `${path}.at`) as SimTimeMs,
    intensity: integer(raw.intensity, `${path}.intensity`),
    point: { u: integer(point.u, `${path}.point.u`), v: integer(point.v, `${path}.point.v`) },
  };
}

function surfaceState(input: unknown, path: string): SurfaceState {
  const raw = object(input, ["zones", "carried"], path);
  const state: SurfaceState = {
    zones: list(raw.zones, `${path}.zones`, (value, at) => {
      const zone = object(value, ["zoneId", "channels", "marks"], at);
      return {
        zoneId: text(zone.zoneId, `${at}.zoneId`),
        channels: list(zone.channels, `${at}.channels`, (entry, entryAt) => {
          const channel = object(entry, ["channel", "value", "remainder", "settledAt"], entryAt);
          return {
            channel: text(channel.channel, `${entryAt}.channel`),
            value: integer(channel.value, `${entryAt}.value`),
            remainder: decimal(channel.remainder, `${entryAt}.remainder`),
            settledAt: decimal(channel.settledAt, `${entryAt}.settledAt`) as SimTimeMs,
          };
        }),
        marks: list(zone.marks, `${at}.marks`, surfaceMark),
      };
    }),
    carried: list(raw.carried, `${path}.carried`, (value, at): SurfaceCarried => {
      const entry = object(value, ["objectId", "channel", "amount"], at);
      return {
        objectId: decodeOpaqueId(entry.objectId, "ObjectId", `${at}.objectId`),
        channel: text(entry.channel, `${at}.channel`),
        amount: integer(entry.amount, `${at}.amount`),
      };
    }),
  };
  validateSurfaceState(state);
  return state;
}

function utilityPolicy(input: unknown, path: string): UtilityPolicy {
  const raw = object(
    input,
    [
      "schemaVersion",
      "scorer",
      "scorerVersion",
      "thirstWeight",
      "expectationWeight",
      "travelWeight",
      "unitsPerSecond",
      "perceptionRange",
      "biteQuantity",
      "hungerReliefPerUnit",
      "thirstReliefPerUnit",
    ],
    path,
    [
      "ambiguity",
      "decisionPoints",
      "repertoire",
      "familySafety",
      "scaleExpectationByNeed",
      "wants",
      "work",
    ],
  );
  version(raw, path);
  if (raw.scaleExpectationByNeed !== undefined && typeof raw.scaleExpectationByNeed !== "boolean")
    fail(`${path}.scaleExpectationByNeed`, "expected a boolean");
  if (raw.scorer !== "clockgrove.routine-utility") fail(`${path}.scorer`, "unsupported scorer");
  if (raw.scorerVersion !== 1) fail(`${path}.scorerVersion`, "unsupported scorer version");
  return {
    schemaVersion: 1,
    scorer: "clockgrove.routine-utility",
    scorerVersion: 1,
    thirstWeight: integer(raw.thirstWeight, `${path}.thirstWeight`),
    expectationWeight: integer(raw.expectationWeight, `${path}.expectationWeight`),
    ...(raw.scaleExpectationByNeed === undefined
      ? {}
      : { scaleExpectationByNeed: raw.scaleExpectationByNeed }),
    travelWeight: integer(raw.travelWeight, `${path}.travelWeight`),
    unitsPerSecond: decimal(raw.unitsPerSecond, `${path}.unitsPerSecond`),
    perceptionRange: decimal(raw.perceptionRange, `${path}.perceptionRange`),
    biteQuantity: integer(raw.biteQuantity, `${path}.biteQuantity`),
    hungerReliefPerUnit: integer(raw.hungerReliefPerUnit, `${path}.hungerReliefPerUnit`),
    thirstReliefPerUnit: integer(raw.thirstReliefPerUnit, `${path}.thirstReliefPerUnit`),
    ...(raw.familySafety === undefined
      ? {}
      : { familySafety: familySafety(raw.familySafety, `${path}.familySafety`) }),
    ...(raw.wants === undefined ? {} : { wants: list(raw.wants, `${path}.wants`, thingWant) }),
    ...(raw.work === undefined ? {} : { work: workPolicy(raw.work, `${path}.work`) }),
    ...(raw.repertoire === undefined
      ? {}
      : { repertoire: routineRepertoire(raw.repertoire, `${path}.repertoire`) }),
    ...(raw.ambiguity === undefined
      ? {}
      : { ambiguity: ambiguityDeclaration(raw.ambiguity, `${path}.ambiguity`) }),
    ...(raw.decisionPoints === undefined
      ? {}
      : {
          decisionPoints: decisionPointsDeclaration(raw.decisionPoints, `${path}.decisionPoints`),
        }),
  };
}

/** Reads the durations and times of day; `validateWorkPolicy` checks everything else. */
function workPolicy(input: unknown, path: string): WorkPolicy {
  const raw = input as Record<string, unknown>;
  if (raw === null || typeof raw !== "object") fail(path, "expected an object");
  const span = (value: unknown, at: string) => {
    const entry = object(value, ["startMs", "endMs"], at);
    return {
      startMs: decimal(entry.startMs, `${at}.startMs`),
      endMs: decimal(entry.endMs, `${at}.endMs`),
    };
  };
  return {
    ...raw,
    hours: span(raw.hours, `${path}.hours`),
    turnMs: decimal(raw.turnMs, `${path}.turnMs`),
    restMs: decimal(raw.restMs, `${path}.restMs`),
    ...(raw.market === undefined ? {} : { market: span(raw.market, `${path}.market`) }),
  } as WorkPolicy;
}

function familySafety(input: unknown, path: string): NonNullable<UtilityPolicy["familySafety"]> {
  const raw = object(
    input,
    ["dependentStages", "maxParentDistance", "refugeObjectId", "rainIntensityAtLeast"],
    path,
  );
  return {
    dependentStages: list(raw.dependentStages, `${path}.dependentStages`, text),
    maxParentDistance: decimal(raw.maxParentDistance, `${path}.maxParentDistance`),
    refugeObjectId: decodeOpaqueId(raw.refugeObjectId, "ObjectId", `${path}.refugeObjectId`),
    rainIntensityAtLeast: integer(raw.rainIntensityAtLeast, `${path}.rainIntensityAtLeast`),
  };
}

function thingWant(input: unknown, path: string): ThingWant {
  const raw = object(input, ["actorId", "thingId", "want", "weight"], path, ["placeId"]);
  return {
    actorId: decodeOpaqueId(raw.actorId, "ObjectId", `${path}.actorId`),
    thingId: decodeOpaqueId(raw.thingId, "ObjectId", `${path}.thingId`),
    want: text(raw.want, `${path}.want`) as ThingWant["want"],
    ...(raw.placeId === undefined
      ? {}
      : { placeId: decodeOpaqueId(raw.placeId, "ObjectId", `${path}.placeId`) }),
    weight: integer(raw.weight, `${path}.weight`),
  };
}

function routineRepertoire(input: unknown, path: string): RoutineRepertoire {
  const raw = object(
    input,
    ["schemaVersion", "choiceStream", "timingStream", "timingJitterMs", "routines"],
    path,
  );
  version(raw, path);
  return {
    schemaVersion: 1,
    choiceStream: text(raw.choiceStream, `${path}.choiceStream`),
    timingStream: text(raw.timingStream, `${path}.timingStream`),
    timingJitterMs: decimal(raw.timingJitterMs, `${path}.timingJitterMs`),
    routines: list(raw.routines, `${path}.routines`, (value, at) => {
      const entry = object(value, ["kind", "weight", "durationMs"], at);
      return {
        kind: text(entry.kind, `${at}.kind`) as RoutineRepertoire["routines"][number]["kind"],
        weight: integer(entry.weight, `${at}.weight`),
        durationMs: decimal(entry.durationMs, `${at}.durationMs`),
      };
    }),
  };
}

/** Decodes the JSON shape (`maxMargin` as a decimal string); `validateUtilityPolicy` checks bounds. */
function decisionPointsDeclaration(input: unknown, path: string): DecisionPointsDeclaration {
  const raw = object(input, ["schemaVersion", "points"], path);
  version(raw, path);
  return {
    schemaVersion: 1,
    points: list(raw.points, `${path}.points`, (value, at) => {
      const point = object(
        value,
        [
          "id",
          "trigger",
          "candidates",
          "signatureScope",
          "marginBuckets",
          "features",
          "modelAlias",
          "confidenceThreshold",
          "budget",
          "fallback",
        ],
        at,
        ["scope"],
      );
      const scope =
        point.scope === undefined
          ? undefined
          : object(point.scope, [], `${at}.scope`, ["actorIds", "archetypes"]);
      const trigger = object(point.trigger, ["kind"], `${at}.trigger`, ["maxMargin"]);
      const budget = object(point.budget, ["maxCalls", "maxMicrousd"], `${at}.budget`);
      const buckets = object(point.marginBuckets, ["noneMax", "smallMax"], `${at}.marginBuckets`);
      return {
        id: point.id,
        ...(scope === undefined
          ? {}
          : {
              scope: {
                ...(scope.actorIds === undefined
                  ? {}
                  : { actorIds: list(scope.actorIds, `${at}.scope.actorIds`, (id) => id) }),
                ...(scope.archetypes === undefined
                  ? {}
                  : { archetypes: list(scope.archetypes, `${at}.scope.archetypes`, (id) => id) }),
              },
            }),
        trigger:
          trigger.maxMargin === undefined
            ? { kind: trigger.kind }
            : {
                kind: trigger.kind,
                maxMargin: decimal(trigger.maxMargin, `${at}.trigger.maxMargin`),
              },
        candidates: point.candidates,
        signatureScope: point.signatureScope,
        marginBuckets: {
          noneMax: decimal(buckets.noneMax, `${at}.marginBuckets.noneMax`),
          smallMax: decimal(buckets.smallMax, `${at}.marginBuckets.smallMax`),
        },
        features: list(point.features, `${at}.features`, (feature) => feature),
        modelAlias: point.modelAlias,
        confidenceThreshold: integer(point.confidenceThreshold, `${at}.confidenceThreshold`),
        budget: {
          maxCalls: integer(budget.maxCalls, `${at}.budget.maxCalls`),
          maxMicrousd: integer(budget.maxMicrousd, `${at}.budget.maxMicrousd`),
        },
        fallback: point.fallback,
      } as DecisionPointDeclaration;
    }),
  };
}

/** Decodes the JSON shape; `validateUtilityPolicy` checks kinds, order and bounds. */
function ambiguityDeclaration(input: unknown, path: string): AmbiguityDeclaration {
  const raw = object(input, ["schemaVersion", "conditions"], path);
  if (raw.schemaVersion !== AMBIGUITY_DECLARATION_VERSION)
    fail(`${path}.schemaVersion`, "unsupported schema version");
  return {
    schemaVersion: AMBIGUITY_DECLARATION_VERSION,
    conditions: list(
      raw.conditions,
      `${path}.conditions`,
      (value, at) => ({ ...object(value, ["kind"], at, ["maxMarginBp"]) }) as AmbiguityCondition,
    ),
  };
}

function scriptedCognitionState(input: unknown, path: string): ScriptedCognitionState {
  const raw = object(input, ["schemaVersion", "source", "entries"], path);
  version(raw, path);
  if (raw.source !== "scripted") fail(`${path}.source`, 'expected the source "scripted"');
  return {
    schemaVersion: 1,
    source: "scripted",
    entries: list(raw.entries, `${path}.entries`, (value, at) => {
      const entry = object(
        value,
        ["ref", "kind", "actorId", "targetObjectId", "value", "effectiveAt"],
        at,
        ["attributedTo"],
      );
      if (entry.kind !== "belief" && entry.kind !== "memory")
        fail(`${at}.kind`, "expected belief or memory");
      return {
        ref: text(entry.ref, `${at}.ref`),
        kind: entry.kind,
        actorId: decodeOpaqueId(entry.actorId, "ObjectId", `${at}.actorId`),
        targetObjectId: decodeOpaqueId(entry.targetObjectId, "ObjectId", `${at}.targetObjectId`),
        value: integer(entry.value, `${at}.value`),
        effectiveAt: decimal(entry.effectiveAt, `${at}.effectiveAt`) as SimTimeMs,
        ...(entry.attributedTo === undefined
          ? {}
          : { attributedTo: decodeOpaqueId(entry.attributedTo, "ObjectId", `${at}.attributedTo`) }),
      };
    }),
  };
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
    "useCondition",
    "conversationMode",
    "scriptedConversationLines",
    "locationId",
    "containment",
    "resource",
    "individual",
    "made",
    "partOf",
    "lifecycle",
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
    ...(raw.individual === undefined ? {} : { individual: individualSchema.parse(raw.individual) }),
    ...(raw.made === undefined ? {} : { made: z.literal(true).parse(raw.made) }),
    ...(raw.partOf === undefined
      ? {}
      : { partOf: decodeOpaqueId(raw.partOf, "ObjectId", `${path}.partOf`) }),
    ...(raw.personality === undefined
      ? {}
      : { personality: personalitySchema.parse(raw.personality) }),
    ...(raw.useCondition === undefined
      ? {}
      : { useCondition: useConditionSchema.parse(raw.useCondition) }),
    ...(raw.physics === undefined ? {} : { physics: physicsSchema.parse(raw.physics) }),
    ...(raw.lifecycle === undefined ? {} : { lifecycle: lifecycleSchema.parse(raw.lifecycle) }),
    ...(raw.needs === undefined ? {} : { needs: needs(raw.needs, `${path}.needs`) }),
    ...(raw.shelter === undefined ? {} : { shelter: shelter(raw.shelter, `${path}.shelter`) }),
    ...(raw.weatherProtection === undefined
      ? {}
      : {
          weatherProtection: weatherProtection(raw.weatherProtection, `${path}.weatherProtection`),
        }),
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

function object(
  input: unknown,
  required: readonly string[],
  path: string,
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    fail(path, "expected a JSON object");
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null)
    fail(path, "expected a plain JSON object");
  const fields = Object.getOwnPropertyDescriptors(input);
  for (const key of Reflect.ownKeys(fields)) {
    if (typeof key !== "string" || ![...required, ...optional].includes(key))
      fail(path, "unknown field");
    if (!("value" in fields[key]!)) fail(`${path}.${key}`, "accessors are not JSON data");
    if (fields[key]!.value === undefined) fail(`${path}.${key}`, "undefined is not JSON data");
  }
  for (const key of required)
    if (!Object.hasOwn(fields, key)) fail(`${path}.${key}`, "missing field");
  return input as Record<string, unknown>;
}

function list<T>(
  input: unknown,
  path: string,
  decode: (input: unknown, path: string) => T,
): readonly T[] {
  if (!Array.isArray(input) || input.length > 10000)
    fail(path, "expected an array with at most 10000 entries");
  return Array.from(input, (value: unknown, index: number) => decode(value, `${path}[${index}]`));
}

function text(input: unknown, path: string): string {
  if (typeof input !== "string" || input.length === 0 || input.length > 512)
    fail(path, "expected a nonempty string of at most 512 characters");
  return input;
}

function integer(input: unknown, path: string): number {
  if (typeof input !== "number" || !Number.isSafeInteger(input) || Object.is(input, -0))
    fail(path, "expected a safe integer");
  return input;
}

function decimal(input: unknown, path: string): bigint {
  if (typeof input !== "string" || input.length > 256 || !/^(?:0|-?[1-9][0-9]*)$/u.test(input))
    fail(path, "expected a canonical decimal string");
  return BigInt(input);
}

function version(input: Record<string, unknown>, path: string): void {
  if (input.schemaVersion !== 1) fail(`${path}.schemaVersion`, "unsupported schema version");
}

function fail(path: string, message: string): never {
  throw new ContractDecodeError(path, message);
}
