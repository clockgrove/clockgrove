import { discoveryNeedSenses } from "@clockgrove/domain";
import type { VisitorDeclaration } from "../declaration.js";
import { forEachEntry, isFaulty, knownIds, unreadIn } from "../errors.js";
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
          knownIds(policy, "standingSounds", policy.standingSounds),
          report,
          new Set(policy.spaces.flatMap((room) => room.exits.map((exit) => exit.name))),
          policy.uses,
          new Map(
            policy.commons?.settings.map(({ id, options }) => [
              id,
              new Set(options.map((option) => option.id)),
            ]),
          ),
        ),
    },
  },
  agrees: {
    // After games and know-how have both been read.
    order: 166,
    check({ path, policy, report }) {
      const lessons = knownIds(policy, "knowHow", policy.knowHow);
      // A thing or a room with a fault may have had what a need asks for.
      const thingsRead = !policy.entities.some(isFaulty);
      const roomsRead = !policy.spaces.some(isFaulty);
      forEachEntry(policy.games, ({ needs }, i) => {
        needs?.forEach((need, j) => {
          const { when } = need;
          if ("skill" in need && !lessons.has(need.skill))
            report(
              "INVALID_POLICY",
              `${path}.games[${i}].needs[${j}].skill`,
              "expected declared know-how",
            );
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
                    return discoveryNeedSenses(item.discoverBy, actions).includes(sense);
                  });
            if (!available && thingsRead && !unreadIn(policy).has("standingSounds"))
              report(
                "INVALID_POLICY",
                `${at}.sense`,
                "expected a declared light, discovery or standing sound",
              );
          }
          if (
            when.kind === "use" &&
            when.use === "tear" &&
            thingsRead &&
            !policy.entities.some((item) => item.id === when.targetId && item.media)
          )
            report("INVALID_POLICY", `${at}.targetId`, "expected visitor media");
          if (
            when.kind === "use" &&
            when.use !== "strike" &&
            thingsRead &&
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
            roomsRead &&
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
      const bodies = knownIds(policy, "bodies", policy.bodies);
      const closed = new Set(
        policy.spaces.filter((room) => room.denyEntry !== undefined).map((room) => room.id),
      );
      const known = new Set(
        policy.knowHow?.filter(({ writingIn }) => !writingIn).map(({ id }) => id),
      );
      forEachEntry(policy.games, ({ starts }, i) => {
        if (!starts) return;
        const root = path + ".games[" + i + "].starts";
        if (starts.invitedBody !== undefined && !bodies.has(starts.invitedBody))
          report("INVALID_POLICY", root + ".invitedBody", "expected a declared visitor body");
        starts.roleBodies?.forEach(({ body }, j) => {
          if (!bodies.has(body))
            report(
              "INVALID_POLICY",
              root + ".roleBodies[" + j + "].body",
              "expected a declared visitor body",
            );
        });
        const check = (rows: typeof starts.initial, field: string) => {
          rows.forEach(({ body, place, knowHow }, j) => {
            const at = `${path}.games[${i}].starts.${field}[${j}]`;
            if (body !== undefined && !bodies.has(body))
              report("INVALID_POLICY", `${at}.body`, "expected a declared visitor body");
            if (place !== undefined && closed.has(place))
              report("INVALID_POLICY", `${at}.place`, "expected an open visitor space");
            knowHow?.forEach((id, k) => {
              if (!known.has(id) && !unreadIn(policy).has("knowHow"))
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
