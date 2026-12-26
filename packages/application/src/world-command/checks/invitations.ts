// visit-after: moved
import type { VisitCheck } from "../visit-rule.js";

const invitations: VisitCheck = ({ visit: { invited }, state }) => {
  if (!invited) return undefined;
  const room = state.commons?.rooms.find(({ spaceId }) => spaceId === invited.spaceId);
  // Both lists are sorted, as the room keeps them.
  if ((room?.admitted ?? []).join("\0") !== invited.personaIds.join("\0"))
    return {
      code: "scene-changed",
      reason:
        "Who is invited there has changed since you said that. Say it again if you still mean it.",
    };
  return undefined;
};
export default invitations;
