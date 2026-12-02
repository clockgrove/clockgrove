import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../../packages/simulator/cli/repo.js";
import { SCENARIOS } from "./journal-long-runs.js";
import { scenarioDocument } from "./journal-parity.js";
import {
  AUTONOMOUS_MODES,
  autonomousScenarioParity,
  reportAutonomousParity,
} from "./world-owner/autonomous-parity.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/autonomous-parity.long-run.test.ts";
// Decision: 26 min per pack. The residents pack took 875 s in Qualification run 39604752325
// and 953 s locally once fence-gap-portal and street-dwell joined (785 s before), near the former
// 20 min; its parent test, 2 min longer, still ends before the evidence wrapper's 30 min deadline
// (scripts/ci/evidence.mjs), so an overrun names its pack.
const PACK_TIMEOUT_MS = 26 * 60_000;
// Decision (issue 580, docs/runbooks/testing.md "A slow test must earn its time"): fixture/reference's
// 16 scenarios in all seven modes outgrew PACK_TIMEOUT_MS (timed out at 26 min in Qualification run
// 46743468212). The claim here is that every mode of delivering time reaches the headless state;
// what each scenario's content does is already proven for every scenario, cheaper, by
// native-parity.long-run.test.ts and the journal parity long runs. So fixture/reference keeps one
// scenario for each kind of due work and step it drives (needs, decay, perception, learning, social
// learning, weather, moves, death and its successor) and leaves out the eight whose time is method,
// long horizons and long walks (s per scenario, four children at once on 24 cores, issue 580):
// months-fast-forward 764, walk-crossings 572, cedar-growth 437, birth-and-parentage 281,
// boundary-walk 278, fence-gap-portal 164, street-dwell 146, surface-marks 132. Kept: 629 s of 3403.
const LEFT_OUT: ReadonlySet<string> = new Set([
  "fixture/reference/months-fast-forward",
  "fixture/reference/walk-crossings",
  "fixture/reference/cedar-growth",
  "fixture/reference/birth-and-parentage",
  "fixture/reference/boundary-walk",
  "fixture/reference/fence-gap-portal",
  "fixture/reference/street-dwell",
  "fixture/reference/surface-marks",
]);
const PARITY_SCENARIOS = SCENARIOS.filter(
  ([pack, scenario]) => !LEFT_OUT.has(`${pack}/${scenario}`),
);

describe.concurrent("autonomous native complete scenario parity", () => {
  for (const pack of [...new Set(SCENARIOS.map(([pack]) => pack))]) {
    it.skipIf(isNativeWorldOwnerChild())(
      `owns bounded ${pack} native process and disposable PostgreSQL`,
      async () => {
        await runNativeWorldOwnerProcess(FILE, pack, {
          vitestConfig: "apps/runtime/vitest.long-run.config.ts",
          timeoutMs: PACK_TIMEOUT_MS,
          inheritOutput: true,
        });
      },
      PACK_TIMEOUT_MS + 120_000,
    );
  }
  it.skipIf(!isNativeWorldOwnerChild())(
    "compares each chosen scenario and every variant in all execution modes",
    async () => {
      expect(AUTONOMOUS_MODES).toEqual([
        "headless",
        "frequent-alarms",
        "long-sleep",
        "workflow-catch-up",
        "redelivery",
        "restart",
        "replacement",
      ]);
      await withNativeWorldOwner(async (owner) => {
        for (const [, scenario] of PARITY_SCENARIOS.filter(([pack]) => pack === owner.packName)) {
          const runs = await autonomousScenarioParity(owner, scenario);
          expect(reportAutonomousParity(runs)).toEqual([]);
          const { runs: variants } = await scenarioDocument(
            join(REPO_ROOT, "worlds", owner.packName, "scenarios", `${scenario}.json`),
          );
          expect(runs.map((run) => `${run.mode}:${run.run}`)).toEqual(
            AUTONOMOUS_MODES.flatMap((mode) => variants.map((run) => `${mode}:${run}`)),
          );
          expect(runs.map((run) => run.continuation)).toEqual(runs.map(() => "none"));
        }
      });
    },
    PACK_TIMEOUT_MS,
  );
});

// Issue 616. The owner idles while the runner computes a scenario's pure advance, and workerd
// evicts an idle owner: death-and-successor's 27-day advance idled it past that in a loaded
// Qualification run, and its new incarnation, which had forgotten the perception fault, learned and
// diverged. Here the eviction is forced at that point, after the fault is set and before any due
// work, on favorite-snack-house, which learns the same way in a fifth of the time; the run still
// matches the pure reference. It runs after the parity above, never beside it: a child owns one
// native runtime at a time.
it.skipIf(!isNativeWorldOwnerChild())(
  "keeps the learning fault across an evicted owner in frequent-alarms mode",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      if (owner.packName !== "fixture/reference") return;
      const runs = await autonomousScenarioParity(owner, "favorite-snack-house", undefined, {
        modes: ["frequent-alarms"],
        evictAfterStart: true,
      });
      expect(runs.map(({ semantic, reference }) => semantic === reference)).toEqual([true]);
    });
  },
  60_000,
);
