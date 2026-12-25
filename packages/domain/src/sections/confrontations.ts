import {
  type ConfrontationDeclaration,
  type ConfrontationEventData,
  type ConfrontationMemory,
  type ConfrontationProgress,
  reduceConfrontation,
  validateConfrontationMemories,
  validateConfrontationState,
  validateConfrontations,
} from "../confrontation.js";
import { declare } from "../events/declaration.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { listPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    confrontations: {
      policy: "confrontations";
      state: "confrontations" | "confrontationMemories";
      events: ConfrontationEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    readonly confrontations?: readonly ConfrontationDeclaration[];
  }
  interface WorldState {
    readonly confrontations?: readonly ConfrontationProgress[];
    /** Resident-owned result text; excluded from physical hashes and public projection. */
    readonly confrontationMemories?: readonly ConfrontationMemory[];
  }
}

const reduce: SectionReducer<"confrontations"> = (state, event, advanced) => {
  switch (event.type) {
    case "confrontation.started":
    case "confrontation.opened":
    case "confrontation.resolved":
      return { ...advanced, ...reduceConfrontation(state, event) };
  }
};

export const confrontationsSection: WorldSection<"confrontations"> = {
  id: "confrontations",
  policy: {
    confrontations: {
      order: 30,
      check: ({ confrontations }) => validateConfrontations(confrontations),
      decode(value) {
        validateConfrontations(value);
        return value;
      },
    },
  },
  state: {
    confrontations: {
      order: 30,
      check: (state) => validateConfrontationState(state.confrontations),
      change: listPart(
        "confrontations",
        validateConfrontationState,
        (r: { id: string }) => r.id,
        64,
      ),
      decode(value) {
        validateConfrontationState(value);
        return value;
      },
    },
    confrontationMemories: {
      order: 40,
      private: true,
      check: (state) => validateConfrontationMemories(state.confrontationMemories),
      change: listPart(
        "confrontationMemories",
        validateConfrontationMemories,
        (r: { id: string }) => r.id,
        64,
      ),
      decode(value) {
        validateConfrontationMemories(value);
        return value;
      },
    },
  },
  events: {
    "confrontation.started": declare(1, ["payload", "playerId"], ["payload", "residentId"], null),
    "confrontation.opened": declare(1, ["payload", "playerId"], ["payload", "residentId"], null),
    "confrontation.resolved": declare(
      1,
      ["payload", "residentId"],
      ["payload", "residentTo"],
      null,
    ),
  },
  reduce,
};
