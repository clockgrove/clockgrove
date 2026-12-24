// test-tier: 2
// test-seconds: 18
// test-claim: Confirmed entity, component and relationship operations commit fresh live commands
//   and recover exact retries
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { testPhysicalPromotion } from "./physical-promotion-cases.js";

testPhysicalPromotion("entity", "component", "relationship");
