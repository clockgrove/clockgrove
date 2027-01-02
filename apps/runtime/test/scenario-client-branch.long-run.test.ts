// test-tier: 2
// test-seconds: 1200
// test-claim: Every frozen scenario converges through the SDK and forks an independently advancing
//   replayable branch at its final authored boundary.
// test-reason: Native owner and PostgreSQL scenario executions are nightly qualification.

import type { ActorHouseholdView } from "@clockgrove/contracts";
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
import { scenarioRecovery } from "./world-owner/scenario-recovery.js";

const FILE = "apps/runtime/test/scenario-client-branch.long-run.test.ts";
const cases = [
  ...freeze.scenarios
    .filter((entry) => "scenario" in entry)
    .map(({ id }) => ({ id, pack: "fixture/reference", scenario: id })),
  ...(
    [
      ["fixture", "neutral-conformance"],
      ["playground", "weathered-rock"],
      ["mirror-room", "mirror-room-surviving-testimony"],
      ["mirror-room", "mirror-room-traces"],
    ] as const
  ).map(([pack, scenario]) => ({ id: `${pack}/${scenario}`, pack, scenario })),
];
for (const { id, pack, scenario } of cases) {
  const name = `${id}: SDK convergence and independent replayable branch`;
  it.skipIf(isNativeWorldOwnerChild())(
    `native ${name}`,
    ({ task }) =>
      runNativeWorldOwnerProcess(FILE, pack, {
        launcher: task.fullTestName,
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
          const recovery = scenarioRecovery(owner);
          const results = await nativeScenarioParity(owner, scenario, {
            inspectBoundary: recovery.boundary,
            inspectRun: async (run) => {
              await recovery.final(
                scenario === "birth-and-parentage" || scenario === "death-and-successor",
              );
              if (scenario === "death-and-successor") {
                const view = await owner.request("/v1/runtime/actors/household", {
                  version: 1,
                  ...owner.scope,
                  actorId: "fixture.keeper",
                });
                expect(view.status).toBe(200);
                const ties = (view.body as ActorHouseholdView).edges
                  .filter((edge) => edge.kind === "subjective")
                  .map(({ relationship: tie }) => [tie.type, tie.cause, tie.revision]);
                expect(ties).toEqual([
                  ["familiarity", "owner-death", 6],
                  ["fear", "owner-death", 24],
                  ["trust", "owner-death", 26],
                ]);
              }
              await scenarioClientAndBranch(owner, `${id.replaceAll("/", ":")}-${run}`);
            },
          });
          expect(reportNativeParity(results)).toEqual([]);
        },
        { ruleExecution: "off" },
      ),
    1_200_000,
  );
}
