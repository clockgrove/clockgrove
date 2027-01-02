import type { ObjectId, SimTimeMs } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "../actor-process.js";
import { declare } from "../events/declaration.js";
import {
  characterHolder,
  type Lift,
  type PersonEventData,
  type PersonFacts,
  reducePersonEvent,
  validateLifts,
  validateSupport,
  type WaySupport,
  withoutLiftsOf,
} from "../people.js";
import { taskBodies } from "../promises.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { listPart, validateOwnedPart } from "../state-checks.js";
import { knowHowSchema, tiredUntilSchema } from "../visitor-body.js";
import type { WorldEvent, WorldState } from "../world.js";

const startingLessons = z
  .array(z.strictObject({ id: z.string(), cause: z.enum(["taught", "read", "worked-out"]) }))
  .min(1);

declare module "../section.js" {
  interface WorldSections {
    people: {
      state: "lifts" | "waySupport";
      thing: "knowHow" | "startingLessons" | "tiredUntil";
      command: "lifts" | "waySupport";
      events: PersonEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    /** Things several people lift together, by the thing's id; absent while there are none. */
    readonly lifts?: readonly Lift[];
    readonly waySupport?: readonly WaySupport[];
  }
  interface WorldEntity {
    /** What a character knows and how tired it is: `PersonFacts`. */
    readonly knowHow?: readonly string[];
    readonly startingLessons?: NonNullable<PersonFacts["startingLessons"]>;
    readonly tiredUntil?: SimTimeMs;
  }
}

/** `state` without the lifts of what `event` takes elsewhere or puts away: nobody lifts it there. */
export function liftsAfter(state: WorldState, event: WorldEvent): WorldState {
  if (state.lifts === undefined && state.waySupport === undefined) return state;
  switch (event.type) {
    case "entity.relocated":
    case "containment.put":
    case "movement.portal-crossed":
      return withoutLiftsBy(state, [event.payload.objectId]);
    case "character.arrived":
      return withoutLiftsBy(state, [event.payload.objectId, ...(event.payload.along ?? [])]);
    case "place.departed":
      return withoutLiftsBy(
        state,
        event.payload.cargo.entities.map(({ objectId }) => objectId),
      );
    case "order.moved":
      return withoutLiftsBy(state, event.payload.moved);
    case "order.tried":
      return withoutLiftsBy(state, event.payload.fetched ? [event.payload.fetched] : []);
    case "social.promise-kept":
      return event.payload.task === undefined
        ? state
        : withoutLiftsBy(state, taskBodies(event.payload, state.entities));
    default:
      return state;
  }
}

/** `state` without the lifts of any of `ids`, whether they are lifted or lift. */
const withoutLiftsBy = (state: WorldState, ids: Iterable<string>): WorldState =>
  [...ids].reduce(
    (left, id) =>
      withoutLiftsOf(withoutLiftsOf(left, { person: characterHolder(id as ObjectId) }), {
        objectId: id,
      }),
    state,
  );

const liftsChange = listPart(
  "lifts",
  // When one ends, none of those left has changed.
  (changed) => {
    if (Array.isArray(changed) ? changed.length > 0 : changed !== undefined) validateLifts(changed);
  },
  (r: Lift) => r.objectId,
  Number.POSITIVE_INFINITY,
);

const reduce: SectionReducer<"people"> = (_state, event, advanced) =>
  reducePersonEvent(advanced, event);

export const peopleSection: WorldSection<"people"> = {
  id: "people",
  state: {
    waySupport: {
      order: 26,
      ends: true,
      check: (state) => validateOwnedPart(state.waySupport, validateSupport),
      change(before, next) {
        if (next.waySupport !== undefined && next.waySupport !== before.waySupport)
          validateOwnedPart(next.waySupport, validateSupport);
      },
    },
    lifts: {
      order: 25,
      ends: true,
      check: (state) => validateOwnedPart(state.lifts, validateLifts),
      change: liftsChange,
    },
  },
  thing: {
    knowHow: {
      check: (thing) => validateOwnedPart(thing.knowHow, knowHowSchema.parse),
      kept: () => true,
    },
    startingLessons: {
      check(thing) {
        const lessons = startingLessons.parse(thing.startingLessons);
        knowHowSchema.parse(lessons.map(({ id }) => id)).forEach((id) => {
          if (!thing.knowHow?.includes(id))
            throw new DomainValidationError(
              "entity.startingLessons",
              "starting lesson must be known",
            );
        });
      },
      kept: () => true,
    },
    tiredUntil: {
      check: (thing) => void tiredUntilSchema.parse(thing.tiredUntil),
      kept: () => true,
    },
  },
  events: {
    /** One act of all its bearers, whom the payload lists; it names no one of them as its actor. */
    "lift.raised": declare(1, null, ["payload", "objectId"], null),
    "lift.carried": declare(1, null, ["payload", "objectId"], null),
    "lift.set-down": declare(1, null, ["payload", "objectId"], null),
    "lift.asked": declare(1, ["payload", "by", "objectId"], ["payload", "objectId"], null),
    "lift.answered": declare(1, ["payload", "person", "objectId"], ["payload", "objectId"], null),
    "way.released": declare(1, ["payload", "objectId"], null, null),
    "person.learned": declare(1, null, ["payload", "person", "objectId"], null),
    "person.worked": declare(1, ["payload", "person", "objectId"], null, null),
  },
  reduce,
};
