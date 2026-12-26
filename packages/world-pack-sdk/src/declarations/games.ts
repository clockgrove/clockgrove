import type { VisitorDeclaration } from "../declaration.js";
import { fail } from "../errors.js";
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
  agrees: {
    // After games and know-how have both been read.
    order: 166,
    check({ path, policy }) {
      const known = new Set(policy.knowHow?.map(({ id }) => id));
      policy.games?.forEach(({ starts }, i) => {
        if (!starts) return;
        const check = (rows: typeof starts.initial, field: string) => {
          rows.forEach(({ knowHow }, j) =>
            knowHow?.forEach((id, k) => {
              if (!known.has(id))
                fail(
                  "INVALID_POLICY",
                  `${path}.games[${i}].starts.${field}[${j}].knowHow[${k}]`,
                  "expected declared know-how",
                );
            }),
          );
        };
        check(starts.initial, "initial");
        if ("reserved" in starts.late) check(starts.late.reserved, "late.reserved");
      });
    },
  },
};
