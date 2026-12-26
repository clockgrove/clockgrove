import type { SimTimeMs } from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import { decimal, integer, list, object, text, version } from "../decode.js";
import {
  classifyRainChange,
  type EnvironmentEventData,
  type EnvironmentPolicy,
  type EnvironmentState,
  validateEnvironmentPolicy,
  validateEnvironmentState,
} from "../environment/environment.js";
import { declare } from "../events/declaration.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { requireBasisPoints, requireEntity, validateOwnedPart } from "../state-checks.js";
import { reduceSurfaceRainSettlement } from "../surface.js";
import type { WorldState } from "../world.js";

declare module "../section.js" {
  interface WorldSections {
    environment: {
      policy: "environment";
      state: "environment";
      events: EnvironmentEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    /** Optional so policies without a day/night and weather cycle keep their canonical encoding. */
    readonly environment?: EnvironmentPolicy;
  }
  interface WorldState {
    /** Present exactly when the policy declares an environment. */
    readonly environment?: EnvironmentState;
  }
}

const reduce: SectionReducer<"environment"> = (state, event, advanced) => {
  switch (event.type) {
    case "environment.phase-changed": {
      const record = requireEnvironment(state);
      if (event.simulationTime !== record.nextPhaseBoundary)
        throw new DomainValidationError(
          "event.simulationTime",
          "must equal the next phase boundary",
        );
      const next = {
        ...record,
        phase: event.payload.phase,
        lightBand: event.payload.lightBand,
        nextPhaseBoundary: event.payload.nextPhaseBoundary,
      };
      if (next.nextPhaseBoundary <= event.simulationTime)
        throw new DomainValidationError("event.nextPhaseBoundary", "must lie after the event time");
      validateEnvironmentState(next, "event.environment");
      return { ...advanced, environment: next };
    }
    case "weather.transitioned": {
      const record = requireEnvironment(state);
      if (event.simulationTime !== record.nextWeatherBoundary)
        throw new DomainValidationError(
          "event.simulationTime",
          "must equal the next weather boundary",
        );
      requireBasisPoints(event.payload.rainIntensity, "event.rainIntensity");
      if (
        event.payload.rainChange !==
        classifyRainChange(state.weather.rainIntensity, event.payload.rainIntensity)
      )
        throw new DomainValidationError("event.rainChange", "does not describe the rain change");
      const next = {
        ...record,
        segmentIndex: event.payload.segmentIndex,
        temperatureBand: event.payload.temperatureBand,
        nextWeatherBoundary: event.payload.nextWeatherBoundary,
      };
      if (next.nextWeatherBoundary <= event.simulationTime)
        throw new DomainValidationError(
          "event.nextWeatherBoundary",
          "must lie after the event time",
        );
      validateEnvironmentState(next, "event.environment");
      return {
        ...advanced,
        weather: { rainIntensity: event.payload.rainIntensity },
        environment: next,
        ...(event.payload.surfaces === undefined
          ? {}
          : {
              surfaces: reduceSurfaceRainSettlement(
                state,
                event.simulationTime,
                event.payload.surfaces,
              ),
            }),
      };
    }
    case "exposure.threshold-crossed": {
      const entity = requireEntity(state, event.payload.objectId);
      if (entity.needs === undefined)
        throw new DomainValidationError("event.objectId", "entity has no needs component");
      if (!["wet", "uncomfortable"].includes(event.payload.threshold))
        throw new DomainValidationError("event.threshold", "unsupported exposure threshold");
      if (!["entered", "left"].includes(event.payload.direction))
        throw new DomainValidationError("event.direction", "unsupported crossing direction");
      requireBasisPoints(event.payload.wetness, "event.wetness");
      return advanced;
    }
  }
};

export const environmentSection: WorldSection<"environment"> = {
  id: "environment",
  policy: {
    environment: {
      order: 80,
      check: (policy) => validateEnvironmentPolicy(policy.environment),
      decode: environmentPolicy,
    },
  },
  state: {
    environment: {
      order: 140,
      check: (state) => validateOwnedPart(state.environment, validateEnvironmentState),
      change(before, next) {
        if (next.environment !== before.environment)
          validateOwnedPart(next.environment, validateEnvironmentState);
      },
      decode: environmentState,
    },
  },
  events: {
    "environment.phase-changed": { ...declare(1, null, null, null), feed: "weather" },
    "weather.transitioned": { ...declare(1, null, null, null), feed: "weather" },
    "exposure.threshold-crossed": {
      ...declare(1, null, ["payload", "objectId"], null),
      feed: "wellbeing",
    },
  },
  reduce,
};

function requireEnvironment(state: WorldState): EnvironmentState {
  if (state.environment === undefined)
    throw new DomainValidationError("state.environment", "the state has no environment record");
  return state.environment;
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
