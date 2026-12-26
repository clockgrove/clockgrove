import type { VisitorDeclaration } from "../declaration.js";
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
  policy: { holdings: { order: 155, read: (value, at) => parseHoldings(value, at) } },
  agrees: {
    order: 165,
    check: ({ path, policy }) =>
      checkHoldingGames(policy.holdings, `${path}.holdings`, policy.games),
  },
};
