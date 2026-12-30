import type { ObjectId } from "@clockgrove/contracts";
import { z } from "zod";
import {
  type CharacterEventData,
  type Exchange,
  reduceCharacterEvent,
  validateExchanges,
  type WarnedOf,
} from "../characters.js";
import { declare } from "../events/declaration.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { listPart, validateOwnedPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    exchanges: {
      state: "exchanges";
      thing: "answeredCall" | "warned";
      events: CharacterEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldEntity {
    /** Caller whose summons brought this resident here. Cleared on relocation. */
    readonly answeredCall?: { readonly callerId: ObjectId; readonly revision: bigint };
    /** Whom this resident has warned players of, one entry for each. */
    readonly warned?: readonly WarnedOf[];
  }
  interface WorldState {
    /** Characters and players talking with each other; absent while nobody is. */
    readonly exchanges?: readonly Exchange[];
  }
}

const call = z.strictObject({ callerId: z.string().min(1), revision: z.bigint().nonnegative() });
const time = z.number().int().nonnegative();
const warned = z
  .array(z.strictObject({ personaId: z.string().min(1), at: time, atRevision: time.optional() }))
  .min(1)
  .refine((all) => new Set(all.map((one) => one.personaId)).size === all.length);

const exchangeChange = listPart(
  "exchanges",
  // When one ends, none of those left has changed.
  (changed) => {
    if (Array.isArray(changed) ? changed.length > 0 : changed !== undefined)
      validateExchanges(changed);
  },
  ({ actorId, personaId }: Exchange) => `${actorId}\u0000${personaId}`,
  Number.POSITIVE_INFINITY,
);

const reduce: SectionReducer<"exchanges"> = (state, event, advanced) => {
  switch (event.type) {
    case "character.turned":
    case "character.called":
    case "character.left":
    case "character.arrived":
    case "exchange.opened":
    case "exchange.ended": {
      const { exchanges: _exchanges, ...rest } = advanced;
      return { ...rest, ...reduceCharacterEvent(state, event) };
    }
  }
};

export const exchangesSection: WorldSection<"exchanges"> = {
  id: "exchanges",
  state: {
    exchanges: {
      order: 20,
      ends: true,
      check: (state) => validateOwnedPart(state.exchanges, validateExchanges),
      change: exchangeChange,
    },
  },
  thing: {
    answeredCall: {
      check: (thing) => validateOwnedPart(thing.answeredCall, call.parse),
      kept: () => true,
    },
    warned: {
      check: (thing) => validateOwnedPart(thing.warned, warned.parse),
      kept: () => true,
    },
  },
  events: {
    "character.turned": declare(1, ["payload", "objectId"], ["payload", "towardId"], null),
    "character.called": declare(1, ["payload", "objectId"], null, null),
    "character.left": declare(1, ["payload", "objectId"], null, null),
    "character.arrived": { ...declare(1, ["payload", "objectId"], null, null), feed: "movement" },
    "exchange.opened": declare(1, ["payload", "actorId"], null, null),
    "exchange.ended": declare(1, ["payload", "actorId"], null, null),
  },
  reduce,
};
