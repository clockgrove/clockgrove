import { VISITOR_WITHDRAW } from "../../visitor/families.list.js";
import type { VisitCheck } from "../visit-rule.js";

/**
 * In a world of many places a player acts by the membership that lets them in: of the first place's own
 * room, or of the room everyone enters by. From there they walk as the pack's ways allow. A membership of
 * any other room gives no body, and no part in the room that body would stand in.
 */
const room: VisitCheck = ({ visit, request, locked, state, standing }) => {
  if (standing || state.place === undefined) return undefined;
  if (!state.place.first)
    return {
      code: "other-place",
      reason: "Players are in the world's first place, not in this one.",
    };
  const { authorizedSpaceId: asked, command } = request;
  // Whom a removal takes out may have been known in any room, and who deletes a thing is judged by itself.
  const judged = locked.departing !== undefined || command.type === VISITOR_WITHDRAW;
  if (asked === undefined || judged || asked === visit.installed.policy.entrySpaceId)
    return undefined;
  return { code: "other-room", reason: "Your place in this world is for another room only." };
};
export default room;
