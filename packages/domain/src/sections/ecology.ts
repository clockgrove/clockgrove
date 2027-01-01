import { decodeOpaqueId, type SimTimeMs } from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import { withResourceQuantity } from "../amounts.js";
import { decimal, integer, list, object, text, version } from "../decode.js";
import {
  type EcologyEventData,
  type EcologyPolicy,
  type EcologyState,
  MAX_ECOLOGY_ENTRIES,
  settleArrivals,
  validateEcologyPolicy,
  validateEcologyState,
} from "../ecology/ecology.js";
import { withEntities } from "../entity-list.js";
import { declare } from "../events/declaration.js";
import type { SectionReducer, WorldSection } from "../section.js";
import {
  byObjectId,
  listPart,
  requireBasisPoints,
  requireEcology,
  requireEntity,
  requireName,
  validateOwnedPart,
  withEcology,
} from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    ecology: {
      policy: "ecology";
      state: "ecology";
      events: EcologyEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    /** Optional, versioned and allowed only with `environment`; absent keeps the canonical encoding. */
    readonly ecology?: EcologyPolicy;
  }
  interface WorldState {
    /** Present exactly when the policy declares an ecology. */
    readonly ecology?: EcologyState;
  }
}

const reduce: SectionReducer<"ecology"> = (state, event, advanced) => {
  switch (event.type) {
    case "resource.weather-integrated": {
      const entity = requireEntity(state, event.payload.objectId);
      const ecology = requireEcology(state);
      const entry = ecology.waterHolders?.find(
        (candidate) => candidate.objectId === entity.objectId,
      );
      const { collected, evaporated, integratedAt, collectionRemainder, evaporationRemainder } =
        event.payload;
      if (
        entry === undefined ||
        entity.resource?.kind !== "water" ||
        integratedAt !== event.simulationTime ||
        integratedAt <= entry.integratedAt ||
        !Number.isSafeInteger(collected) ||
        collected < 0 ||
        !Number.isSafeInteger(evaporated) ||
        evaporated < 0
      )
        throw new DomainValidationError("event", "invalid weather integration");
      const quantity = BigInt(entity.resource.quantity) + BigInt(collected) - BigInt(evaporated);
      if (quantity < 0n || quantity > BigInt(Number.MAX_SAFE_INTEGER))
        throw new DomainValidationError("event", "invalid weather inventory");
      return {
        ...advanced,
        entities: withEntities(state.entities, [
          [
            entity.objectId,
            { ...entity, resource: withResourceQuantity(entity.resource!, Number(quantity)) },
          ],
        ]),
        ecology: {
          ...ecology,
          waterHolders: ecology.waterHolders!.map((candidate) =>
            candidate.objectId !== entity.objectId
              ? candidate
              : { ...candidate, collectionRemainder, evaporationRemainder, integratedAt },
          ),
        },
      };
    }
    case "resource.appeared": {
      const entity = requireEntity(state, event.payload.objectId);
      if (!Number.isSafeInteger(event.payload.quantity) || event.payload.quantity <= 0)
        throw new DomainValidationError("event.quantity", "expected positive material units");
      if (entity.resource === undefined || entity.resource.kind !== event.payload.kind)
        throw new DomainValidationError("event.kind", "incompatible resource");
      if (entity.resource.quantity > Number.MAX_SAFE_INTEGER - event.payload.quantity)
        throw new DomainValidationError("event.quantity", "exceeds the material quantity range");
      const entities = withEntities(state.entities, [
        [
          entity.objectId,
          {
            ...entity,
            resource: withResourceQuantity(
              entity.resource!,
              entity.resource!.quantity + event.payload.quantity,
            ),
          },
        ],
      ]);
      return {
        ...advanced,
        entities,
        ...withEcology(
          settleArrivals(state.ecology, state.entities, entities, event.simulationTime),
        ),
      };
    }
    case "resource.spoiled": {
      const entity = requireEntity(state, event.payload.objectId);
      if (state.ecology?.perishables.some((entry) => entry.objectId === entity.objectId) !== true)
        throw new DomainValidationError("event.objectId", "not a perishable holder");
      if (
        event.payload.kind !== "food" ||
        entity.resource?.kind !== "food" ||
        entity.resource.quantity <= 0 ||
        event.payload.quantity !== entity.resource.quantity
      )
        throw new DomainValidationError(
          "event.quantity",
          "spoilage removes the whole food quantity",
        );
      const entities = withEntities(state.entities, [
        [
          entity.objectId,
          {
            ...entity,
            resource: { ...entity.resource!, quantity: 0 },
          },
        ],
      ]);
      return {
        ...advanced,
        entities,
        ...withEcology(
          settleArrivals(state.ecology, state.entities, entities, event.simulationTime),
        ),
      };
    }
    case "growth.stage-changed": {
      const ecology = requireEcology(state);
      const plant = ecology.plants.find((entry) => entry.objectId === event.payload.objectId);
      if (plant === undefined) throw new DomainValidationError("event.objectId", "not a plant");
      if (
        !Number.isSafeInteger(event.payload.stageIndex) ||
        event.payload.stageIndex <= plant.stage ||
        event.payload.stageIndex > 15
      )
        throw new DomainValidationError("event.stageIndex", "must advance the plant stage");
      requireName(event.payload.stageName, "event.stageName");
      let entities = state.entities;
      if (event.payload.yield !== undefined) {
        if (event.payload.stageIndex !== plant.stage + 1)
          throw new DomainValidationError(
            "event.stageIndex",
            "yield must enter the next plant stage",
          );
        const quantity = event.payload.yield.quantity;
        const entity = requireEntity(state, plant.objectId);
        if (!Number.isSafeInteger(quantity) || quantity <= 0 || Object.is(quantity, -0))
          throw new DomainValidationError(
            "event.yield.quantity",
            "expected positive material units",
          );
        if (entity.resource?.kind !== "food")
          throw new DomainValidationError("event.objectId", "a yielding plant must hold food");
        if (entity.resource.quantity > Number.MAX_SAFE_INTEGER - quantity)
          throw new DomainValidationError(
            "event.yield.quantity",
            "exceeds the material quantity range",
          );
        entities = withEntities(state.entities, [
          [
            entity.objectId,
            {
              ...entity,
              resource: withResourceQuantity(
                entity.resource!,
                entity.resource!.quantity + quantity,
              ),
            },
          ],
        ]);
      }
      if (event.payload.spoiled !== undefined) {
        const entity = requireEntity(state, plant.objectId);
        if (
          event.payload.yield !== undefined ||
          event.payload.stageIndex !== plant.stage + 1 ||
          entity.resource?.kind !== "food" ||
          entity.resource.quantity <= 0 ||
          event.payload.spoiled.quantity !== entity.resource.quantity
        )
          throw new DomainValidationError(
            "event.spoiled.quantity",
            "a spoiling stage removes all of the plant's food on entering the next stage",
          );
        entities = withEntities(state.entities, [
          [entity.objectId, { ...entity, resource: { ...entity.resource!, quantity: 0 } }],
        ]);
      }
      return {
        ...advanced,
        entities,
        ecology: {
          ...ecology,
          plants: ecology.plants.map((entry) =>
            entry === plant ? { ...entry, stage: event.payload.stageIndex } : entry,
          ),
        },
      };
    }
    case "growth.integrated": {
      const ecology = requireEcology(state);
      const plant = ecology.plants.find((entry) => entry.objectId === event.payload.objectId);
      if (plant === undefined) throw new DomainValidationError("event.objectId", "not a plant");
      requireBasisPoints(event.payload.wetness, "event.wetness");
      if (
        typeof event.payload.growingMs !== "bigint" ||
        event.payload.growingMs < plant.growingMs ||
        typeof event.payload.wetnessRemainder !== "bigint" ||
        event.payload.wetnessRemainder < 0n
      )
        throw new DomainValidationError("event.growingMs", "must integrate forward");
      if (
        event.payload.integratedAt !== event.simulationTime ||
        event.payload.integratedAt < plant.integratedAt
      )
        throw new DomainValidationError(
          "event.integratedAt",
          "must integrate forward through the event simulation time",
        );
      return {
        ...advanced,
        ecology: {
          ...ecology,
          plants: ecology.plants.map((entry) =>
            entry === plant
              ? {
                  ...entry,
                  growingMs: event.payload.growingMs,
                  wetness: event.payload.wetness,
                  wetnessRemainder: event.payload.wetnessRemainder,
                  integratedAt: event.payload.integratedAt,
                }
              : entry,
          ),
        },
      };
    }
  }
};

export const ecologySection: WorldSection<"ecology"> = {
  id: "ecology",
  policy: {
    ecology: {
      order: 100,
      check: (policy, _, unread) =>
        validateEcologyPolicy(
          policy.ecology,
          policy.environment,
          undefined,
          !unread.has("environment"),
        ),
      decode: ecologyPolicy,
    },
  },
  state: {
    ecology: {
      order: 150,
      check: (state) => validateOwnedPart(state.ecology, validateEcologyState),
      change: listPart("ecology", validateEcologyState, byObjectId, MAX_ECOLOGY_ENTRIES, {
        neighbours: false,
      }),
      decode: ecologyState,
    },
  },
  events: {
    "resource.appeared": declare(1, null, ["payload", "objectId"], null),
    "resource.weather-integrated": {
      ...declare(1, null, ["payload", "objectId"], {
        quantities: ["collected", "evaporated"],
      }),
      feed: "resource",
    },
    "resource.spoiled": { ...declare(1, null, ["payload", "objectId"], null), feed: "resource" },
    "growth.stage-changed": { ...declare(1, null, ["payload", "objectId"], null), feed: "growth" },
    "growth.integrated": declare(1, null, ["payload", "objectId"], { quantities: [] }),
  },
  reduce,
};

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
