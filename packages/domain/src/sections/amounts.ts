import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "../actor-process.js";
import {
  type AmountEventData,
  type AmountsPolicy,
  changeAmounts,
  type IndividualState,
  individualSchema,
  validateAmounts,
} from "../amounts.js";
import { BY_ATTRIBUTION, declare } from "../events/declaration.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { requireName, validateOwnedPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    amounts: {
      policy: "amounts";
      thing: "made" | "partOf" | "individual";
      events: AmountEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    /** Optional kinds of stuff and creature that come in amounts ([amounts](../../docs/amounts.md)). */
    readonly amounts?: AmountsPolicy;
  }
  interface WorldEntity {
    /** An act, not the pack, made this amount: it leaves the world once nothing is left of it. */
    readonly made?: true;
    /** The amount it was first divided from, by any number of divisions: whose that is, this is. */
    readonly partOf?: ObjectId;
    /** One who left its group: an amount of one, with a name. */
    readonly individual?: IndividualState;
  }
}

const reduce: SectionReducer<"amounts"> = (_state, event, advanced, elsewhere) => {
  switch (event.type) {
    case "amount.divided":
    case "amount.joined":
    case "amount.made":
    case "amount.settled": {
      const made =
        event.type === "amount.divided"
          ? event.payload.objectId
          : event.type === "amount.made" && event.payload.made.archetypeId !== undefined
            ? event.payload.made.objectId
            : undefined;
      if (made !== undefined && elsewhere.holds(made))
        throw new DomainValidationError("event.objectId", "not a new amount");
      return changeAmounts(advanced, event);
    }
  }
};

export const amountsSection: WorldSection<"amounts"> = {
  id: "amounts",
  policy: {
    amounts: {
      order: 130,
      check() {
        /* With the other kinds the policy names, by `agrees`. */
      },
      decode: (value) => value as AmountsPolicy,
    },
  },
  agrees: {
    order: 130,
    check: (policy, pack, unread) => validateAmounts(policy, pack.archetypes, unread),
  },
  thing: {
    made: {
      check(thing) {
        if (thing.made !== true || thing.resource === undefined)
          throw new DomainValidationError("entity.made", "only an amount is made by an act");
      },
      kept: (next) => next.resource !== undefined,
      decode: (value) => z.literal(true).parse(value),
    },
    partOf: {
      check(thing) {
        requireName(thing.partOf!, "entity.partOf");
        if (thing.made !== true)
          throw new DomainValidationError("entity.partOf", "only an act divides an amount");
      },
      decode: (value, path) => decodeOpaqueId(value, "ObjectId", path),
    },
    individual: {
      check(thing) {
        validateOwnedPart(thing.individual, individualSchema.parse);
        if ((thing.resource?.quantity ?? 2) > 1)
          throw new DomainValidationError("entity.individual", "an individual is an amount of one");
      },
      decode: (value) => individualSchema.parse(value),
    },
  },
  events: {
    "amount.divided": declare(1, BY_ATTRIBUTION, ["payload", "fromObjectId"], null),
    "amount.joined": declare(1, BY_ATTRIBUTION, ["payload", "toObjectId"], null),
    "amount.made": {
      ...declare(1, ["payload", "actorId"], ["payload", "made", "objectId"], null),
      feed: "resource",
    },
    "amount.settled": {
      ...declare(1, BY_ATTRIBUTION, ["payload", "objectId"], null),
      feed: "resource",
    },
  },
  reduce,
};
