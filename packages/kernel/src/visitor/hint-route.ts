import type { GamePerson, OpenGame, WorldState } from "@clockgrove/domain";
import { samePerson } from "@clockgrove/domain";
import type { VisitorSenses } from "./knowledge.js";

/** Match a search seat to a live player without retaining the searcher's synthetic identity. */
// package-export
export function hintPosition(
  state: WorldState,
  open: OpenGame,
  who: GamePerson,
  senses: VisitorSenses,
) {
  const seat = open.players.findIndex((p) => samePerson(p, who));
  const player = open.players[seat];
  const space = state.visitors?.find((v) => v.personaId === who.personaId)?.spaceId;
  if (!space || !player || open.since === undefined) return;
  const held = state.entities.flatMap(({ objectId, heldBy }) =>
    heldBy?.kind === "persona" && heldBy.personaId === who.personaId ? [objectId] : [],
  );
  return {
    at: JSON.stringify([
      seat,
      space,
      held.sort(),
      [...player.awarded].sort(),
      [...senses.burning].sort(),
      senses.discoveries.map((d) => d.objectId).sort(),
    ]),
    elapsedMs: (state.simulationTime - open.since).toString(),
  };
}
