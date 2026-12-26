import { visitorsOf } from "@clockgrove/kernel";
import { visitorOf } from "../../visitor/bodies.js";
import type { VisitCheck } from "../visit-rule.js";

const body: VisitCheck = ({ visit, request, state, standing }) => {
  if (!visit.installed.policy.playerNeeds) return;
  const actor = visitorsOf(state).body(visitorOf(request.command.attribution));
  if (actor?.needs?.diedBy) return { code: "policy-denied", reason: "This body has died." };
  if (actor?.steppedOut && !standing && request.command.type !== "visitor.care")
    return { code: "policy-denied", reason: "Return to your body first." };
  return undefined;
};
export default body;
