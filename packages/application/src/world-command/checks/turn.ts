// visit-before: moved
import { isHarmChoice } from "../../visitor/harm-choice.js";
import { checkTurn } from "../play-time.js";
import type { VisitCheck } from "../visit-rule.js";

const turn: VisitCheck = ({ visit, request, locked, state, timed, workTurn, behind, standing }) => {
  if (!standing && !isHarmChoice(request.command))
    checkTurn(
      locked.clockPolicy,
      state.simulationTime,
      request.authorityDecision.inputs.personaId!,
      visit.installed.policy,
      timed,
      workTurn,
      behind,
    );
  return undefined;
};
export default turn;
