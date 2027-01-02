import { decodeOpaqueId, type SimTimeMs } from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import { decimal, fail, integer, list, object, text, version } from "../decode.js";
import { findEntity } from "../entity-list.js";
import { declare } from "../events/declaration.js";
import { LIFECYCLE_MAX_ENTRIES } from "../lifecycle/lifecycle.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { livesPart, requireBasisPoints, requireWellbeingEntry } from "../state-checks.js";
import {
  validateWellbeingPolicy,
  validateWellbeingState,
  type WellbeingEventData,
  type WellbeingPolicy,
  type WellbeingState,
} from "../wellbeing/wellbeing.js";

import type { WorldEvent, WorldState } from "../world.js";

declare module "../section.js" {
  interface WorldSections {
    wellbeing: {
      policy: "wellbeing";
      state: "wellbeing";
      events: WellbeingEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    /** Optional, versioned and allowed independently of `environment`; absent keeps the canonical encoding. */
    readonly wellbeing?: WellbeingPolicy;
  }
  interface WorldState {
    /** Present exactly when the policy declares a wellbeing. */
    readonly wellbeing?: WellbeingState;
  }
}

/** Leaving ends exposure even if another command brings the actor back at the same instant. */
export function wellbeingAfterMovement(
  next: WorldState,
  event: WorldEvent,
): WellbeingState | undefined {
  if (
    next.wellbeing &&
    (event.type === "character.arrived" ||
      event.type === "confrontation.resolved" ||
      event.type === "entity.relocated" ||
      event.type === "lift.carried" ||
      event.type === "order.moved" ||
      event.type === "social.promise-kept" ||
      event.type === "place.arrived" ||
      event.type === "place.returned")
  ) {
    const left = next.wellbeing.entries.filter(
      (entry) =>
        entry.danger && findEntity(next.entities, entry.objectId)?.spaceId !== entry.danger.spaceId,
    );
    if (left.length) {
      const gone = new Set(left);
      const entries = next.wellbeing.entries.map((entry) => {
        if (!gone.has(entry)) return entry;
        const { danger: _, ...rest } = entry;
        return rest;
      });
      return { entries };
    }
  }
  return undefined;
}

const reduce: SectionReducer<"wellbeing"> = (state, event, advanced) => {
  switch (event.type) {
    case "wellbeing.integrated": {
      const { wellbeing, entry } = requireWellbeingEntry(state, event.payload.objectId);

      requireBasisPoints(event.payload.health, "event.health");
      for (const key of ["healthRemainder"] as const)
        if (typeof event.payload[key] !== "bigint" || event.payload[key] < 0n)
          throw new DomainValidationError(`event.${key}`, "must be a nonnegative bigint");
      if (
        event.payload.integratedAt !== event.simulationTime ||
        event.payload.integratedAt < entry.integratedAt
      )
        throw new DomainValidationError(
          "event.integratedAt",
          "must integrate forward through the event simulation time",
        );
      const { danger: previous, ...rest } = entry;
      const danger = event.payload.danger === undefined ? previous : event.payload.danger;
      return {
        ...advanced,
        wellbeing: {
          entries: wellbeing.entries.map((candidate) =>
            candidate === entry
              ? {
                  ...rest,
                  ...(danger && { danger }),
                  health: event.payload.health,
                  healthRemainder: event.payload.healthRemainder,
                  integratedAt: event.payload.integratedAt,
                }
              : candidate,
          ),
        },
      };
    }
    case "needs.threshold-crossed":
      requireWellbeingEntry(state, event.payload.objectId);
      if (
        !findEntity(state.entities, event.payload.objectId)?.actor?.meters.some(
          (m) => m.name === event.payload.need,
        )
      )
        throw new DomainValidationError("event.need", "unsupported need");
      requireBasisPoints(event.payload.value, "event.value");
      return advanced;
    case "comfort.changed": {
      const { wellbeing, entry } = requireWellbeingEntry(state, event.payload.objectId);
      if (!["comfortable", "uncomfortable"].includes(event.payload.comfort))
        throw new DomainValidationError("event.comfort", "unsupported comfort");
      const causes = event.payload.causes;
      if (
        !Array.isArray(causes) ||
        causes.some(
          (cause, index) =>
            !findEntity(state.entities, event.payload.objectId)?.actor?.meters.some(
              (m) => m.name === cause,
            ) ||
            (index > 0 && !(causes[index - 1]! < cause)),
        )
      )
        throw new DomainValidationError("event.causes", "must be sorted unique comfort causes");
      if ((causes.length === 0) !== (event.payload.comfort === "comfortable"))
        throw new DomainValidationError("event.causes", "must be empty exactly when comfortable");
      return {
        ...advanced,
        wellbeing: {
          entries: wellbeing.entries.map((candidate) =>
            candidate === entry ? { ...candidate, comfort: event.payload.comfort } : candidate,
          ),
        },
      };
    }
    case "health.threshold-crossed":
      requireWellbeingEntry(state, event.payload.objectId);
      if (event.payload.threshold !== "critical")
        throw new DomainValidationError("event.threshold", "unsupported health threshold");
      if (!["entered", "left"].includes(event.payload.direction))
        throw new DomainValidationError("event.direction", "unsupported crossing direction");
      requireBasisPoints(event.payload.health, "event.health");
      return advanced;
  }
};

export const wellbeingSection: WorldSection<"wellbeing"> = {
  id: "wellbeing",
  policy: {
    wellbeing: {
      order: 140,
      check: (policy) => validateWellbeingPolicy(policy.wellbeing, policy.environment),
      decode: wellbeingPolicy,
    },
  },
  state: {
    wellbeing: {
      order: 160,
      ...livesPart("wellbeing", validateWellbeingState),
      decode: wellbeingState,
    },
  },
  events: {
    "wellbeing.integrated": declare(1, null, ["payload", "objectId"], { quantities: [] }),
    "needs.threshold-crossed": {
      ...declare(1, null, ["payload", "objectId"], null),
      feed: "wellbeing",
    },
    "comfort.changed": declare(1, null, ["payload", "objectId"], null),
    "health.threshold-crossed": {
      ...declare(1, null, ["payload", "objectId"], null),
      feed: "wellbeing",
    },
  },
  reduce,
};

function wellbeingPolicy(input: unknown, path: string): WellbeingPolicy {
  const raw = object(
    input,
    ["schemaVersion", "healthLossPerInterval", "healthRecoveryPerInterval", "criticalHealth"],
    path,
    [
      "thirstPerInterval",
      "urgentHunger",
      "urgentThirst",
      "hungerReliefPerUnit",
      "thirstReliefPerUnit",
    ],
  );
  version(raw, path);
  return {
    schemaVersion: 1,
    ...(raw.thirstPerInterval !== undefined && {
      thirstPerInterval: integer(raw.thirstPerInterval, `${path}.thirstPerInterval`),
    }),
    ...(raw.hungerReliefPerUnit !== undefined && {
      hungerReliefPerUnit: integer(raw.hungerReliefPerUnit, `${path}.hungerReliefPerUnit`),
    }),
    ...(raw.thirstReliefPerUnit !== undefined && {
      thirstReliefPerUnit: integer(raw.thirstReliefPerUnit, `${path}.thirstReliefPerUnit`),
    }),
    healthLossPerInterval: integer(raw.healthLossPerInterval, `${path}.healthLossPerInterval`),
    healthRecoveryPerInterval: integer(
      raw.healthRecoveryPerInterval,
      `${path}.healthRecoveryPerInterval`,
    ),
    ...(raw.urgentHunger !== undefined && {
      urgentHunger: integer(raw.urgentHunger, `${path}.urgentHunger`),
    }),
    ...(raw.urgentThirst !== undefined && {
      urgentThirst: integer(raw.urgentThirst, `${path}.urgentThirst`),
    }),
    criticalHealth: integer(raw.criticalHealth, `${path}.criticalHealth`),
  };
}

function wellbeingState(input: unknown, path: string): WellbeingState {
  const raw = object(input, ["entries"], path);
  return {
    entries: list(
      raw.entries,
      `${path}.entries`,
      (value, at) => {
        const entry = object(
          value,
          ["objectId", "health", "healthRemainder", "comfort", "integratedAt"],
          at,
          ["danger"],
        );
        const exposure =
          entry.danger === undefined
            ? undefined
            : object(entry.danger, ["spaceId", "since", "next"], at + ".danger");
        if (entry.comfort !== "comfortable" && entry.comfort !== "uncomfortable")
          fail(`${at}.comfort`, "expected comfortable or uncomfortable");
        return {
          ...(exposure && {
            danger: {
              spaceId: text(exposure.spaceId, at + ".danger.spaceId"),
              since: decimal(exposure.since, at + ".danger.since") as SimTimeMs,
              next: exposure.next === null ? null : integer(exposure.next, at + ".danger.next"),
            },
          }),
          objectId: decodeOpaqueId(entry.objectId, "ObjectId", `${at}.objectId`),
          health: integer(entry.health, `${at}.health`),
          healthRemainder: decimal(entry.healthRemainder, `${at}.healthRemainder`),
          comfort: entry.comfort,
          integratedAt: decimal(entry.integratedAt, `${at}.integratedAt`) as SimTimeMs,
        };
      },
      LIFECYCLE_MAX_ENTRIES,
    ),
  };
}
