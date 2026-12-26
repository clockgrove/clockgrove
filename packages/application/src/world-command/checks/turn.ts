// visit-before: moved
import { checkTurn } from "../play-time.js";
import type { VisitCheck } from "../visit-rule.js";

const turn: VisitCheck = ({ visit, request, locked, state, timed, workTurn, standing }) => {
  if (!standing)
    checkTurn(
      locked.clockPolicy,
      state.simulationTime,
      request.authorityDecision.inputs.personaId!,
      visit.installed.policy,
      timed,
      workTurn,
    );
  return undefined;
};
export default turn;
