import { declare } from "../events/declaration.js";
import {
  type PlaceDeclaration,
  type PlaceEventData,
  type PlaceOfWorld,
  reducePlaceCrossing,
  validatePlaceDeclarations,
} from "../places.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { requireName } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    places: {
      policy: "places";
      state: "place";
      command: "place";
      events: PlaceEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    /** The spaces that run apart from the rest ([places](../../../../docs/protocols/places.md)); absent, all run as one. */
    readonly places?: readonly PlaceDeclaration[];
  }
  interface WorldState {
    /** Which of its world's places this is; absent from a world that is one place. */
    readonly place?: PlaceOfWorld;
  }
}

const reduce: SectionReducer<"places"> = (_state, event, advanced) =>
  reducePlaceCrossing(advanced, event);

export const placesSection: WorldSection<"places"> = {
  id: "places",
  policy: {
    places: {
      order: 25,
      check: (policy) => validatePlaceDeclarations(policy.places),
      decode(value) {
        validatePlaceDeclarations(value);
        return value;
      },
    },
  },
  state: {
    place: {
      order: 5,
      check: (state) => requireName(state.place!.placeId, "state.place.placeId"),
    },
  },
  /** Someone or something going to another place of the world, and what came of it there. */
  events: {
    "place.departed": { ...declare(1, ["payload", "objectId"], null, null), feed: "movement" },
    "place.arrived": { ...declare(1, ["payload", "objectId"], null, null), feed: "movement" },
    "place.refused": declare(1, null, ["payload", "objectId"], null),
    "place.returned": { ...declare(1, ["payload", "objectId"], null, null), feed: "movement" },
  },
  reduce,
};
