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
        parseGames(
          value,
          at,
          spaceIds,
          entityIds,
          policy.holdings,
          new Set(policy.standingSounds?.map((sound) => sound.id)),
        ),
    },
  },
  agrees: {
    // After games and know-how have both been read.
    order: 166,
    check({ path, policy }) {
      if (!policy.games?.some(({ starts }) => starts)) return;
      const closed = new Set(
        policy.spaces.filter((room) => room.denyEntry !== undefined).map((room) => room.id),
      );
      const known = new Set(
        policy.knowHow?.filter(({ writingIn }) => !writingIn).map(({ id }) => id),
      );
      policy.games.forEach(({ starts }, i) => {
        if (!starts) return;
        const check = (rows: typeof starts.initial, field: string) => {
          rows.forEach(({ place, knowHow }, j) => {
            const at = `${path}.games[${i}].starts.${field}[${j}]`;
            if (place !== undefined && closed.has(place))
              fail("INVALID_POLICY", `${at}.place`, "expected an open visitor space");
            knowHow?.forEach((id, k) => {
              if (!known.has(id))
                fail(
                  "INVALID_POLICY",
                  `${at}.knowHow[${k}]`,
                  "expected declared know-how other than a written message",
                );
            });
          });
        };
        check(starts.initial, "initial");
        if ("reserved" in starts.late) check(starts.late.reserved, "late.reserved");
      });
    },
  },
};
