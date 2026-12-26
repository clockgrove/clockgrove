import type { VisitorDeclaration } from "../declaration.js";
import { type GameDeclaration, parseGames } from "../games-policy.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    games: {
      policy: "games";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly games?: readonly GameDeclaration[];
  }
}

export const gamesDeclaration: VisitorDeclaration<"games"> = {
  id: "games",
  policy: {
    games: {
      order: 160,
      read: (value, at, { spaceIds, entityIds, policy }) =>
        parseGames(value, at, spaceIds, entityIds, policy.holdings),
    },
  },
};
