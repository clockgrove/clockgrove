import { visitorsOf } from "@clockgrove/kernel";
import { visitorOf } from "../../visitor/bodies.js";
import { undoActionOf } from "../../visitor/families.list.js";
import type { VisitCheck } from "../visit-rule.js";

const body: VisitCheck = ({ visit, request, state }) => {
  if (!visit.installed.policy.playerNeeds) return;
  // The dead may still take back what killed them, and answer who asks to take something back.
  if (undoActionOf(request.command.type, request.command.payload)) return;
  const actor = visitorsOf(state).body(visitorOf(request.command.attribution));
  if (actor?.needs?.diedBy) return { code: "policy-denied", reason: "This body has died." };
  return undefined;
};
export default body;
