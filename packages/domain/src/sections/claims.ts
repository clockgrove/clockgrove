import { validateWorldClaims, type WorldClaim } from "../claims.js";
import { decimal, list, object } from "../decode.js";
import type { WorldSection } from "../section.js";
import { listPart, validateOwnedPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    claims: {
      state: "claims";
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    /** Claims on plots and commons spaces under a pack's lapse rule; absent when there are none. */
    readonly claims?: readonly WorldClaim[];
  }
}

const claimsChange = listPart(
  "claims",
  // The records that changed: none, when a claim only ended.
  (changed) => {
    if (!Array.isArray(changed) || changed.length > 0) validateWorldClaims(changed);
  },
  (r: WorldClaim) => `${r.place}\u0000${r.id}`,
  Number.POSITIVE_INFINITY,
);

export const claimsSection: WorldSection<"claims"> = {
  id: "claims",
  state: {
    claims: {
      order: 70,
      ends: true,
      check: (state) => validateOwnedPart(state.claims, validateWorldClaims),
      change(before, next) {
        claimsChange(before, next);
        if (next.claims?.length === 0) validateWorldClaims(next.claims);
      },
      decode(value, path) {
        const claims = list(value, path, (input, at) => {
          const entry = object(
            input,
            ["place", "id", "tendedAt", "tendedBy", "act", "warnAt", "deadline", "standing"],
            at,
          );
          const time = (key: string) => decimal(entry[key], `${at}.${key}`);
          return {
            ...entry,
            tendedAt: time("tendedAt"),
            warnAt: time("warnAt"),
            deadline: time("deadline"),
          };
        });
        validateWorldClaims(claims);
        return claims;
      },
    },
  },
};
