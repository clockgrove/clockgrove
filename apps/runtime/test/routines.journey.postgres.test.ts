import { join } from "node:path";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { runScenario } from "@clockgrove/simulator";
import { expect, it } from "vitest";
import { REPO_ROOT } from "../../../packages/simulator/cli/repo.js";
import type { RoutineDiversityDeclaration } from "../../../packages/simulator/src/scenario/document.js";
import {
  RoutineDiversity,
  type RoutineDiversityDecision,
} from "../../../packages/simulator/src/scenario/routine-diversity.js";
import { scenarioDocument } from "./journal-parity.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";
import {
  nativeScenarioParity,
  reportNativeParity,
  withNativeParityOwner,
} from "./world-owner/native-parity.js";

const FILE = "apps/runtime/test/routines.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "runs an unsynchronized household week with every model route disabled",
  () => runNativeWorldOwnerProcess(FILE, "routine-household"),
);
it.skipIf(!isNativeWorldOwnerChild())(
  "matches canonical routine diversity bytes and continues through day seven without models",
  async () => {
    await withNativeParityOwner(
      async (owner) => {
        for (const name of ["routine-day", "routine-week"]) {
          const { document } = await scenarioDocument(
            join(REPO_ROOT, "worlds/routine-household/scenarios", `${name}.json`),
          );
          const authored = document as unknown as { routineDiversity: RoutineDiversityDeclaration };
          const pure = await runScenario(
            { artifact: owner.world.artifact, source: owner.world.source, scenario: document },
            { sha256: sha256Hex },
          );
          if (!pure.ok) throw new Error(pure.error.code);
          const parity = await nativeScenarioParity(owner, name, {
            compareDecisionsWithoutBeliefs: true,
            onRoutineDecisions(run, decisions) {
              const metric = new RoutineDiversity(authored.routineDiversity);
              for (const decision of decisions)
                metric.add(decision as unknown as RoutineDiversityDecision);
              expect(canonicalBytes(metric.report())).toEqual(
                canonicalBytes(
                  pure.value.bundle.runs.find((entry) => entry.name === run)!.routineDiversity,
                ),
              );
              if (name === "routine-week")
                expect(decisions.at(-1)!.simulationTime).toBeGreaterThan(518500000n);
            },
            async inspectRun() {
              expect(
                await owner.sql(
                  "SELECT count(*) FROM clockgrove.usage_events WHERE category IN ('model_call','tool_call')",
                ),
              ).toBe("0");
              expect(
                await owner.sql(
                  "SELECT coalesce(sum(model_calls),0) FROM clockgrove.run_steps WHERE kind='model_attempt'",
                ),
              ).toBe("0");
            },
          });
          expect(reportNativeParity(parity)).toEqual([]);
        }
      },
      { modelRoutes: false },
    );
  },
);
