import {
  applyStructuralRelationship,
  type StructuralRelationship,
  type StructuralRelationshipChange,
  validateStructuralRelationships,
} from "../changesets/relationship.js";
import { BY_ATTRIBUTION, declare } from "../events/declaration.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { countRecords } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    relationships: {
      state: "structuralRelationships";
      events: Readonly<{ type: "relationship.authored"; payload: StructuralRelationshipChange }>;
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly structuralRelationships?: readonly StructuralRelationship[];
  }
}

const reduce: SectionReducer<"relationships"> = (state, event, advanced) => {
  switch (event.type) {
    case "relationship.authored":
      return {
        ...advanced,
        structuralRelationships: applyStructuralRelationship(state, event.payload),
      };
  }
};

export const relationshipsSection: WorldSection<"relationships"> = {
  id: "relationships",
  state: {
    structuralRelationships: {
      order: 190,
      check(state) {
        validateStructuralRelationships(state);
        countRecords(state.structuralRelationships?.length ?? 0);
      },
      change(before, next) {
        if (next.structuralRelationships === before.structuralRelationships) return;
        const held = new Set(before.structuralRelationships);
        const rows = next.structuralRelationships ?? [];
        const changed = rows.filter((_, at) =>
          [at - 1, at, at + 1].some((near) => rows[near] !== undefined && !held.has(rows[near])),
        );
        validateStructuralRelationships({ structuralRelationships: changed });
        countRecords(changed.length);
      },
    },
  },
  events: {
    "relationship.authored": declare(1, BY_ATTRIBUTION, null, null),
  },
  reduce,
};
