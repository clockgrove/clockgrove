import type { VisitorDeclaration } from "../declaration.js";
import { unreadIn } from "../errors.js";
import { checkHoldingGames, type HoldingDeclaration, parseHoldings } from "../holdings-policy.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    holdings: {
      policy: "holdings";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly holdings?: readonly HoldingDeclaration[];
  }
}

export const holdingsDeclaration: VisitorDeclaration<"holdings"> = {
  id: "holdings",
  // Read before the games, whose conditions name its pieces, and held to them after.
  policy: {
    holdings: { order: 155, read: (value, at, { report }) => parseHoldings(value, at, report) },
  },
  agrees: {
    order: 165,
    check: ({ path, policy, report }) => {
      if (!unreadIn(policy).has("games") && !unreadIn(policy).has("holdings"))
        checkHoldingGames(policy.holdings, path, policy.games, report);
    },
  },
};
