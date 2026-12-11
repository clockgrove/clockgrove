import { expect, it } from "vitest";
import freeze from "../../../tests/ci/wave8-entry.json" with { type: "json" };
import { truthOf } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";
import {
  nativeScenarioParity,
  reportNativeParity,
  withNativeParityOwner,
} from "./world-owner/native-parity.js";
import { scenarioClientAndBranch } from "./world-owner/scenario-obligations.js";

const FILE = "apps/runtime/test/scenario-client-branch.long-run.test.ts";
// Non-raccoon conformance names three packs rather than a reference scenario document.
for (const { id } of freeze.scenarios.filter((entry) => "scenario" in entry)) {
  const name = `${id}: SDK convergence and independent replayable branch`;
  it.skipIf(isNativeWorldOwnerChild())(
    `native ${name}`,
    () =>
      runNativeWorldOwnerProcess(FILE, "fixture/reference", {
        vitestConfig: "apps/runtime/vitest.long-run.config.ts",
        testNamePattern: `^${name}$`,
        timeoutMs: 1_200_000,
        prepare: async (fixture) => {
          await truthOf(fixture)(
            `UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe','runtime:world-command','runtime:world-author','runtime:world-inspect'])), privacy_ceiling=jsonb_set(privacy_ceiling, '{allowedCategories}', '["public_scene","private_cognition"]')`,
          );
        },
      }),
    1_320_000,
  );
  it.skipIf(!isNativeWorldOwnerChild())(
    name,
    () =>
      withNativeParityOwner(
        async (owner) => {
          const results = await nativeScenarioParity(owner, id, {
            inspectRun: async (run) => scenarioClientAndBranch(owner, `${id}-${run}`),
          });
          expect(reportNativeParity(results)).toEqual([]);
        },
        { ruleExecution: "off" },
      ),
    1_200_000,
  );
}
