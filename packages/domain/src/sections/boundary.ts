import { DomainValidationError } from "../actor-process.js";
import { withoutSpent, withResourceQuantity } from "../amounts.js";
import {
  type BoundaryExchange,
  type BoundaryExchangeEventData,
  type BoundaryExchangeState,
  validateBoundaryExchangeState,
  validateBoundaryExchanges,
} from "../boundary-exchange.js";
import { settleArrivals } from "../ecology/ecology.js";
import { withEntities } from "../entity-list.js";
import { declare } from "../events/declaration.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { listPart, requireEntity, validateOwnedPart, withEcology } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    boundary: {
      policy: "boundaryExchanges";
      state: "boundaryExchanges";
      events: BoundaryExchangeEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    readonly boundaryExchanges?: readonly BoundaryExchange[];
  }
  interface WorldState {
    readonly boundaryExchanges?: readonly BoundaryExchangeState[];
  }
}

const reduce: SectionReducer<"boundary"> = (state, event, advanced) => {
  switch (event.type) {
    case "boundary.departed":
    case "boundary.returned":
      requireEntity(state, event.payload.actorId);
      return advanced;
    case "resource.boundary-exchanged": {
      const payload = event.payload;
      const entry = state.boundaryExchanges?.find(
        (value) => value.boundaryId === payload.boundaryId,
      );
      const holder = requireEntity(state, payload.objectId);
      if (
        entry === undefined ||
        holder.resource?.kind !== payload.kind ||
        !Number.isSafeInteger(payload.quantity) ||
        payload.quantity <= 0 ||
        (payload.direction !== "import" && payload.direction !== "export") ||
        event.attribution.effectiveActorId !== payload.actorId
      )
        throw new DomainValidationError("event.boundaryId", "invalid boundary exchange");
      const key = payload.direction === "import" ? "supplyRemaining" : "absorbRemaining";
      if (entry[key] < payload.quantity)
        throw new DomainValidationError("event.quantity", "exhausted boundary exchange");
      const entities = withEntities(state.entities, [
        [
          holder.objectId,
          {
            ...holder,
            resource: withResourceQuantity(
              holder.resource!,
              holder.resource!.quantity +
                (payload.direction === "import" ? payload.quantity : -payload.quantity),
            ),
          },
        ],
      ]);
      const next = {
        ...advanced,
        boundaryExchanges: state.boundaryExchanges!.map((value) =>
          value === entry ? { ...value, [key]: value[key] - payload.quantity } : value,
        ),
        entities,
        ...withEcology(
          settleArrivals(state.ecology, state.entities, entities, event.simulationTime),
        ),
      };
      return withoutSpent(next, [payload.objectId]);
    }
    case "resource.boundary-paid": {
      const payload = event.payload;
      const entry = state.boundaryExchanges?.find(
        (value) => value.boundaryId === payload.boundaryId,
      );
      const holder = requireEntity(state, payload.objectId);
      if (
        entry?.purseRemaining === undefined ||
        holder.resource?.kind !== payload.kind ||
        !Number.isSafeInteger(payload.quantity) ||
        payload.quantity <= 0 ||
        !Number.isSafeInteger(holder.resource.quantity + payload.quantity) ||
        event.attribution.effectiveActorId !== payload.actorId
      )
        throw new DomainValidationError("event.boundaryId", "invalid boundary payment");
      if (payload.purseRemaining !== entry.purseRemaining - payload.quantity)
        throw new DomainValidationError("event.purseRemaining", "a payment debits the purse");
      if (payload.purseRemaining < 0)
        throw new DomainValidationError("event.quantity", "exhausted boundary purse");
      const entities = withEntities(state.entities, [
        [
          holder.objectId,
          {
            ...holder,
            resource: withResourceQuantity(
              holder.resource!,
              holder.resource!.quantity + payload.quantity,
            ),
          },
        ],
      ]);
      return {
        ...advanced,
        boundaryExchanges: state.boundaryExchanges!.map((value) =>
          value === entry ? { ...value, purseRemaining: payload.purseRemaining } : value,
        ),
        entities,
        ...withEcology(
          settleArrivals(state.ecology, state.entities, entities, event.simulationTime),
        ),
      };
    }
  }
};

export const boundarySection: WorldSection<"boundary"> = {
  id: "boundary",
  policy: {
    boundaryExchanges: {
      order: 50,
      check: (policy) => validateBoundaryExchanges(policy.boundaryExchanges),
      decode(value) {
        validateBoundaryExchanges(value);
        return value;
      },
    },
  },
  state: {
    boundaryExchanges: {
      order: 50,
      check: (state) => validateOwnedPart(state.boundaryExchanges, validateBoundaryExchangeState),
      change: listPart(
        "boundaryExchanges",
        validateBoundaryExchangeState,
        (r: BoundaryExchangeState) => r.boundaryId,
        64,
      ),
      decode(value) {
        validateBoundaryExchangeState(value);
        return value;
      },
    },
  },
  events: {
    "boundary.departed": declare(1, ["payload", "actorId"], null, null),
    "boundary.returned": declare(1, ["payload", "actorId"], null, null),
    "resource.boundary-exchanged": {
      ...declare(1, ["payload", "actorId"], ["payload", "objectId"], null),
      feed: "resource",
    },
    "resource.boundary-paid": {
      ...declare(1, ["payload", "actorId"], ["payload", "objectId"], null),
      feed: "resource",
    },
  },
  reduce,
};
