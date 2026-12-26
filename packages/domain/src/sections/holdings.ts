import { type PrivateHoldings, validatePrivateHoldings } from "../private-holdings.js";
import type { WorldSection } from "../section.js";
import { validateOwnedPart } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    holdings: {
      state: "privateHoldings";
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    /** What visitors hold unseen ([private holdings](../../docs/private-holdings.md)); absent until a deal. */
    readonly privateHoldings?: PrivateHoldings;
  }
}

const validateStateHoldings: (value: unknown) => void = validatePrivateHoldings;

export const holdingsSection: WorldSection<"holdings"> = {
  id: "holdings",
  state: {
    privateHoldings: {
      order: 115,
      check: (state) => validateOwnedPart(state.privateHoldings, validateStateHoldings),
    },
  },
};
