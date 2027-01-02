// visit-after: room
import { visitorKey } from "@clockgrove/domain";
import { isPlaced, visitorsOf } from "@clockgrove/kernel";
import { visitorOf } from "../../visitor/bodies.js";
import type { VisitCheck } from "../visit-rule.js";

/**
 * In a world of many places a person may be a member of the first room and of the entry room, each by a
 * name of its own. They still have one body: no other name of theirs joins while one is in play or has
 * only stepped out, here, in another place or on the way between two, so whatever takes a person out of
 * the world takes all of them.
 */
const oneBody: VisitCheck = ({ request, locked, state }) => {
  if (state.place === undefined || request.command.type !== "visitor.join") return undefined;
  const me = visitorOf(request.command.attribution);
  // A live world hands an act only the bodies it names, so the others are asked of the world itself.
  const other = (locked.live?.visitors ?? visitorsOf(state))
    .all()
    .some(
      (body) =>
        body.principalId === me.principalId &&
        visitorKey(body) !== visitorKey(me) &&
        (isPlaced(body) || body.steppedOut !== undefined),
    );
  if (locked.elsewhere?.present)
    return {
      code: "already-here",
      reason: "You are in another place of this world already. Act there, or leave it first.",
    };
  return other
    ? {
        code: "already-here",
        reason: "You are in this world already, by your place in another room. Leave there first.",
      }
    : undefined;
};
export default oneBody;
