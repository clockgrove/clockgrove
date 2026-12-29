import type { VisitorDeclaration } from "../declaration.js";
import { forEachEntry } from "../errors.js";
import { uses } from "../game/acts.js";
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
      read: (value, at, { spaceIds, entityIds, policy, report }) =>
        parseGames(
          value,
          at,
          spaceIds,
          entityIds,
          policy.holdings,
          new Set(policy.standingSounds?.map((sound) => sound.id)),
          report,
        ),
    },
  },
  agrees: {
    // After games and know-how have both been read.
    order: 166,
    check({ path, policy, report }) {
      forEachEntry(policy.games, ({ needs }, i) => {
        needs?.forEach(({ when }, j) => {
          const at = `${path}.games[${i}].needs[${j}].when`;
          if (when.kind === "sensed") {
            const { sense } = when;
            const available =
              sense === "light" || sense === "extinguish"
                ? policy.entities.some((item) => item.light)
                : (sense === "listen" && policy.standingSounds?.length) ||
                  policy.entities.some((item) => {
                    if (!item.discoverBy) return false;
                    const actions = policy.stateConditions?.find(
                      (rule) => rule.entityId === item.id && rule.state === "found",
                    )?.actions;
                    if (!actions) return item.discoverBy === sense;
                    const senses = actions.filter(
                      (action) =>
                        action === "listen" ||
                        action === "touch" ||
                        action === "smell" ||
                        action === "taste",
                    );
                    return senses.length
                      ? senses.some((action) => action === sense)
                      : actions.includes("referee") && item.discoverBy === sense;
                  });
            if (!available)
              report(
                "INVALID_POLICY",
                `${at}.sense`,
                "expected a declared light, discovery or standing sound",
              );
          }
          if (
            when.kind === "use" &&
            when.use === "tear" &&
            !policy.entities.some((item) => item.id === when.targetId && item.media)
          )
            report("INVALID_POLICY", `${at}.targetId`, "expected visitor media");
          if (
            when.kind === "use" &&
            when.use !== "strike" &&
            uses.some((use) => use === when.use)
          ) {
            const target = policy.entities.find((item) => item.id === when.targetId);
            const tool = policy.entities.some(
              (item) => item.id !== when.targetId && item.toolUses?.some((use) => use === when.use),
            );
            if (!tool || !target?.visitorUses?.some((use) => use === when.use))
              report(
                "INVALID_POLICY",
                `${at}.use`,
                "expected a declared visitor use with a tool and target",
              );
          }
          if (
            when.kind === "moved" &&
            !policy.spaces.some((space) => space.exits.some((exit) => exit.to === when.spaceId))
          )
            report(
              "INVALID_POLICY",
              `${at}.spaceId`,
              "expected a visitor exit leading to this space",
            );
        });
      });
      if (!policy.games?.some(({ starts }) => starts)) return;
      const closed = new Set(
        policy.spaces.filter((room) => room.denyEntry !== undefined).map((room) => room.id),
      );
      const known = new Set(
        policy.knowHow?.filter(({ writingIn }) => !writingIn).map(({ id }) => id),
      );
      forEachEntry(policy.games, ({ starts }, i) => {
        if (!starts) return;
        const check = (rows: typeof starts.initial, field: string) => {
          rows.forEach(({ place, knowHow }, j) => {
            const at = `${path}.games[${i}].starts.${field}[${j}]`;
            if (place !== undefined && closed.has(place))
              report("INVALID_POLICY", `${at}.place`, "expected an open visitor space");
            knowHow?.forEach((id, k) => {
              if (!known.has(id))
                report(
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
