// visit-after: amounts
import { withOwners } from "@clockgrove/kernel";
import type { VisitPolicy } from "../visit-rule.js";

const ownership: VisitPolicy = (policy, { behavior, shared }) =>
  withOwners(policy, behavior.ownership, shared);
export default ownership;
