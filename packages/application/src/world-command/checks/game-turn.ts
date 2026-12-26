// visit-after: invitations
import { gameTurn, samePerson, takesGameTurn } from "@clockgrove/domain";
import { visitorOf } from "../../visitor/bodies.js";
import type { VisitCheck } from "../visit-rule.js";

const checkGameTurn: VisitCheck = ({ visit, request: { command }, state }) => {
  if (!state.games?.open.length || !command.attribution.personaId || !takesGameTurn(command.type))
    return undefined;
  const actor = visitorOf(command.attribution);
  let waiting = false;
  for (const open of state.games.open) {
    const game = visit.installed.policy.games?.find(({ id }) => id === open.game);
    const turn = game && gameTurn(game, open);
    if (!turn) continue;
    if (samePerson(turn, actor)) return undefined;
    if (open.players.some((player) => player.status === "playing" && samePerson(player, actor)))
      waiting = true;
  }
  return waiting ? { code: "out-of-turn", reason: "It is another player's turn." } : undefined;
};
export default checkGameTurn;
