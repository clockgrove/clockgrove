// test-tier: 2
// test-seconds: 417.4
// test-claim: The residents' one-year run through the Journal on PostgreSQL matches the pure
//   simulator
// test-reason: A long-horizon run (30 days or more): nightly, bounded by its own budget.

import { LONG_RUNS } from "./journal-long-runs.js";
import { journalParityLongRuns } from "./journal-parity-long-run.js";

// pnpm test:long-run (qualification, not per-PR CI): the residents one-year run through the Journal
// against real PostgreSQL. It is the longest run, so it has a file of its own and runs in parallel
// with journal-parity.long-run.test.ts (every scenario and the 30-day runs).

journalParityLongRuns("one-year", {
  scenarios: false,
  longRuns: LONG_RUNS.filter(([, scenario]) => scenario === "long-run-one-year"),
});
