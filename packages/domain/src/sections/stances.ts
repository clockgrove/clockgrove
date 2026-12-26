import { DomainValidationError } from "../actor-process.js";
import { declare } from "../events/declaration.js";
import type { SectionReducer, WorldSection } from "../section.js";
import {
  applyAnswers,
  type StanceEventData,
  type StancesPolicy,
  type StancesState,
  validateStancesAnswered,
  validateStancesPolicy,
  validateStancesState,
} from "../stances.js";
import { requireEntity, validateOwnedPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    stances: {
      policy: "stances";
      state: "stances";
      events: StanceEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    /** How each character treats each subject ([stances](../../../kernel/docs/stances.md)). */
    readonly stances?: StancesPolicy;
  }
  interface WorldState {
    /** What ended a stance or closed a subject; absent until something first does. */
    readonly stances?: StancesState;
  }
}

const reduce: SectionReducer<"stances"> = (state, event, advanced) => {
  const { payload, attribution } = event;
  validateStancesAnswered(payload);
  requireEntity(state, payload.actorId as Parameters<typeof requireEntity>[1]);
  if (attribution.effectiveActorId !== payload.actorId)
    throw new DomainValidationError("event.payload.actorId", "only the character answers");
  const heard = [...payload.answers, ...(payload.unanswered ?? [])];
  if (!heard.some(({ ends, closes, opens }) => ends ?? closes ?? opens)) return advanced;
  return { ...advanced, stances: applyAnswers(state.stances, payload) };
};

export const stancesSection: WorldSection<"stances"> = {
  id: "stances",
  policy: {
    stances: {
      check: (policy) => validateStancesPolicy(policy.stances),
      decode(value) {
        validateStancesPolicy(value);
        return value;
      },
    },
  },
  state: {
    stances: {
      check: (state) => validateOwnedPart(state.stances, validateStancesState),
      decode(value) {
        validateStancesState(value);
        return value;
      },
    },
  },
  events: {
    "social.answered": declare(1, ["payload", "actorId"], null, null),
  },
  reduce,
};
