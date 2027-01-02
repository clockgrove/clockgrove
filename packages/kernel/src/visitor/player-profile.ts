// package-export: *
import { gameCharacterSeat, samePerson, type WorldState } from "@clockgrove/domain";
import type { CarryingFact, CarryingMap } from "./loads.js";
import type { VisitorMap } from "./map.js";
import { FACT_SENSES } from "./plain-facts.js";

type Player = {
  readonly personaId: string;
  readonly worldMembershipId?: string;
  readonly principalId?: string;
};
type Games = Pick<WorldState, "games">;

/** A vacated seat stays spent, but grants nothing. The most recent active game takes precedence. */
export function playerBodyAssignment(state: Games, by: Player) {
  const open = state.games?.open ?? [];
  for (let i = open.length - 1; i >= 0; i--) {
    const game = open[i]!;
    const assigned = game.assignments?.find(
      ({ by: p, start }) =>
        start.body &&
        p.personaId === by.personaId &&
        (!by.worldMembershipId || p.worldMembershipId === by.worldMembershipId) &&
        (!by.principalId || p.principalId === by.principalId),
    );
    if (assigned && game.players.some((p) => p.status === "playing" && samePerson(p, assigned.by)))
      return assigned;
  }
  return undefined;
}

/** The body a player acts with. A character acts with its own, so it has none of these. */
export function playerProfile(
  policy: Pick<VisitorMap, "bodies" | "gameActor">,
  state: Games,
  by: Player,
) {
  if (!policy.bodies) return;
  const actor = policy.gameActor;
  const who = !by.worldMembershipId && actor?.personaId === by.personaId ? actor : by;
  if (who.worldMembershipId === gameCharacterSeat(who.personaId).worldMembershipId) return;
  const assignment = playerBodyAssignment(state, who);
  if (assignment) return policy.bodies.find((body) => body.id === assignment.start.body);
  return policy.bodies[0];
}

// Keep the named subjects available for helpers. Only the actor's local "visitor" alias changes.
const originals = new WeakMap<readonly CarryingFact[], readonly CarryingFact[]>();
const projections = new WeakMap<readonly CarryingFact[], Map<string, readonly CarryingFact[]>>();
function asVisitor(source: readonly CarryingFact[], id: string) {
  const facts = originals.get(source) ?? source;
  let maps = projections.get(facts);
  if (!maps) projections.set(facts, (maps = new Map()));
  let result = maps.get(id);
  if (!result) {
    result =
      id === "visitor"
        ? facts
        : [
            ...facts.filter((row) => row.subject !== "visitor"),
            ...facts
              .filter((row) => row.subject === id)
              .map((row) => ({ ...row, subject: "visitor" })),
          ];
    maps.set(id, result);
    originals.set(result, facts);
  }
  return result;
}

/** Check public alternatives against their own facts, even when the default itself is named visitor. */
export function otherBuild(policy: CarryingMap, test: (map: CarryingMap) => boolean) {
  const facts = policy.facts;
  return facts && policy.bodies?.some(({ id }) => test({ ...policy, facts: asVisitor(facts, id) }));
}

export function playerMap<P extends CarryingMap>(policy: P, state: Games, by: Player): P {
  const profile = playerProfile(policy, state, by);
  if (!profile || !policy.facts) return policy;
  const facts = asVisitor(policy.facts, profile.id);
  const senses = facts.find((row) => row.subject === "visitor" && row.fact === "senses")?.value;
  const bodySenses = [...FACT_SENSES, "taste" as const].filter(
    (s) => !Array.isArray(senses) || senses.includes(s),
  );
  return { ...policy, facts, bodySenses };
}
