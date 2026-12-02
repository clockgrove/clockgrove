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
// Issue 580: fixture/reference's 16 scenarios take about 51 min one after another (measured
// locally), past PACK_TIMEOUT_MS, so its scenarios run in four shares of four, each its own child,
// disposable PostgreSQL and workerd. Share k of n takes the pack's scenarios whose index is k mod n.
const SHARES: Readonly<Record<string, number>> = { "fixture/reference": 4 };
const SHARE_VARIABLE = "CLOCKGROVE_AUTONOMOUS_PARITY_SHARE";

describe.concurrent("autonomous native complete scenario parity", () => {
  for (const pack of [...new Set(SCENARIOS.map(([pack]) => pack))]) {
    const shares = SHARES[pack] ?? 1;
    for (let share = 0; share < shares; share += 1)
      it.skipIf(isNativeWorldOwnerChild())(
        `owns bounded ${pack}${shares === 1 ? "" : ` share ${share + 1} of ${shares}`} native process and disposable PostgreSQL`,
        async () => {
          await runNativeWorldOwnerProcess(FILE, pack, {
            vitestConfig: "apps/runtime/vitest.long-run.config.ts",
            timeoutMs: PACK_TIMEOUT_MS,
            inheritOutput: true,
            childEnvironment: { [SHARE_VARIABLE]: `${share}/${shares}` },
          });
        },
        PACK_TIMEOUT_MS + 120_000,
      );
  }
  it.skipIf(!isNativeWorldOwnerChild())(
    "compares every scenario and variant in all execution modes",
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
      const [share, shares] = (process.env[SHARE_VARIABLE] ?? "0/1").split("/").map(Number);
      await withNativeWorldOwner(async (owner) => {
        const scenarios = SCENARIOS.filter(([pack]) => pack === owner.packName).filter(
          (_, index) => index % (shares ?? 1) === share,
        );
        expect(scenarios.length).toBeGreaterThan(0);
        for (const [, scenario] of scenarios) {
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
