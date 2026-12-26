import { visitorDark, withAmounts } from "@clockgrove/kernel";
import type { VisitPolicy } from "../visit-rule.js";

// What acts divided off or made is named and handled like the pack's own things.
const amounts: VisitPolicy = (policy, { behavior, state, spaceId, senses }) =>
  withAmounts(policy, behavior.amounts, state, !visitorDark(policy, spaceId, state, senses));
export default amounts;
