import type { VisitCheck } from "../visit-rule.js";

const moved: VisitCheck = ({ visit: { from }, locked }) => {
  if (from !== undefined && locked.visitorAnchor && locked.visitorAnchor !== from)
    return {
      code: "scene-changed",
      reason: "You have moved on since you said that. Say it again if you still mean it.",
    };
  return undefined;
};
export default moved;
