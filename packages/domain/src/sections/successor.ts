import { DomainValidationError } from "../actor-process.js";
import type { InstalledSuccessorPolicy } from "../changesets/successor.js";
import { BY_ATTRIBUTION, declare } from "../events/declaration.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { requireName } from "../state-checks.js";
import type { WorldState } from "../world.js";

declare module "../section.js" {
  interface WorldSections {
    successor: {
      state: "successorPolicy";
      events:
        | Readonly<{ type: "policy.successor-referenced"; payload: InstalledSuccessorPolicy }>
        | Readonly<{
            type: "policy.successor-unreferenced";
            payload: { slot: "lifecycle.successor" };
          }>;
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly successorPolicy?: InstalledSuccessorPolicy | null;
  }
}

function checkSuccessor(successorPolicy: WorldState["successorPolicy"]): void {
  if (!successorPolicy) return;
  requireName(successorPolicy.policyRef, "state.successorPolicy.policyRef");
  requireName(successorPolicy.rule, "state.successorPolicy.rule");
}

const reduce: SectionReducer<"successor"> = (state, event, advanced) => {
  switch (event.type) {
    case "policy.successor-referenced":
      if (!state.lifecycle)
        throw new DomainValidationError("state.lifecycle", "lifecycle required");
      return { ...advanced, successorPolicy: event.payload };
    case "policy.successor-unreferenced":
      if (!state.lifecycle || event.payload.slot !== "lifecycle.successor")
        throw new DomainValidationError("event.payload.slot", "lifecycle successor required");
      return { ...advanced, successorPolicy: null };
  }
};

export const successorSection: WorldSection<"successor"> = {
  id: "successor",
  state: {
    successorPolicy: {
      order: 200,
      check: (state) => checkSuccessor(state.successorPolicy),
      change(before, next) {
        if (next.successorPolicy !== before.successorPolicy) checkSuccessor(next.successorPolicy);
      },
    },
  },
  events: {
    "policy.successor-referenced": declare(1, BY_ATTRIBUTION, null, null),
    "policy.successor-unreferenced": declare(1, BY_ATTRIBUTION, null, null),
  },
  reduce,
};
