import { visitorKey } from "@clockgrove/domain";
import { visitorsOf } from "@clockgrove/kernel";
import { visitorOf } from "../../visitor/bodies.js";
import { VISITOR_WITHDRAW } from "../../visitor/families.list.js";
import type { VisitCheck } from "../visit-rule.js";

/**
 * In a world of many places a player acts by the membership that lets them in: in the first place, of its
 * own room or of the room everyone enters by; in another, which they come to on foot, of its first room.
 * From there they walk as the pack's ways allow. A membership of any other room gives no body, and no
 * part in the room that body would stand in.
 */
const room: VisitCheck = ({ visit, request, locked, state, standing }) => {
  if (standing || state.place === undefined) return undefined;
  const { authorizedSpaceId: asked, command } = request;
  // Whom a removal takes out may have been known in any room, and who deletes a thing is judged by itself.
  if (locked.departing !== undefined || command.type === VISITOR_WITHDRAW) return undefined;
  // Whoever undoes or agrees stood here before the world went back (`takenBack`): it may not have them here
  // yet, or have them dead.
  if (!state.place.first && locked.takenBack === undefined) {
    const me = visitorKey(visitorOf(command.attribution));
    const here = (locked.live?.visitors ?? visitorsOf(state))
      .all()
      .some((body) => visitorKey(body) === me && (body.spaceId !== null || body.steppedOut));
    if (!here)
      return {
        code: "other-place",
        reason:
          "You are not in this place. Players enter by the world's first place and walk here.",
      };
  }
  if (asked === undefined || (state.place.first && asked === visit.installed.policy.entrySpaceId))
    return undefined;
  return { code: "other-room", reason: "Your place in this world is for another room only." };
};
export default room;
