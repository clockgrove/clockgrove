// test-tier: 2
// test-seconds: 58
// test-claim: Captured rain causes firsthand learning, teaching, changed shelter choice against
//   unchanged physical control, revised actor skill and native accessibility maintenance. The
//   scripted trace resolves research, policy, guide and preview evidence and verifies replay.
//   Includes the matched visible-shelter destination and movement assertions, plus owner-restart
//   recovery with two SDK clients and model-disabled continuation.
// test-reason: Nightly fault qualification reuses both prepared learning worlds and the research
//   restart; replaces the two redundant 30-second elder-shelter journeys. The shared learning
//   journey measured 57.815 seconds.

import { expect, it } from "vitest";
import { timeLimit } from "../../../scripts/test-tiers.mjs";
import { recordScripted, traceLearning } from "../../../tests/e2e/north-star/manifest.js";
import { triageAnswer } from "./policy-wake-fixture.js";
import { withResearchFixture } from "./research-node-fixture.js";
import { truthOf } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withIndependentNativeWorld,
} from "./world-owner/native-harness.js";
import { northStarLearning } from "./world-owner/north-star-learning.js";

const file = "apps/runtime/test/north-star-learning.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "links captured rain to taught and control shelter choices with model-disabled restart continuation and provider effect isolation",
  () =>
    withResearchFixture(() => {
      process.env.NATIVE_POLICY_SHADOW_SCRIPT = JSON.stringify([triageAnswer("stay:", 1)]);
      return runNativeWorldOwnerProcess(file, "fixture/reference+north-star-learning", {
        queues: true,
        inheritOutput: true,
        prepare: async (fixture) => {
          await truthOf(
            fixture,
          )(`UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-ingest','runtime:world-operate','runtime:world-command','runtime:world-inspect','runtime:world-observe','runtime:world-author'])),privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","operator_evidence","conversation"]}';
  INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) SELECT DISTINCT tenant_id,'principal-outsider' FROM clockgrove.world_memberships;
  INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
  SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-inspector','persona-inspector',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='principal-runtime';`);
        },
      }).finally(() => {
        delete process.env.NATIVE_POLICY_SHADOW_SCRIPT;
      });
    }),
  timeLimit(60_000),
);
it.skipIf(!isNativeWorldOwnerChild())(
  "retains teaching testimony, revised skill and native consolidation from one captured storm",
  async () => {
    let trace: Awaited<ReturnType<typeof traceLearning>> | undefined;
    const outcomes = await Promise.allSettled(
      [true, false].map(async (taught) => {
        let result: Awaited<ReturnType<typeof northStarLearning>> | undefined;
        await withIndependentNativeWorld(
          async (owner) => {
            result = await northStarLearning(owner, taught);
            if (taught) trace = await traceLearning(owner, result);
          },
          { ruleExecution: "on", consolidation: "scripted", researchDeferred: true },
        );
        if (!result) throw new Error("native journey returned no evidence");
        return result;
      }),
    );
    const [taught, control] = outcomes.map((outcome) => {
      if (outcome.status === "rejected") throw outcome.reason;
      return outcome.value;
    });
    expect(taught!.history).toEqual(control!.history);
    expect(taught!.choice.simulationTime).toBe(control!.choice.simulationTime);
    expect(taught!.context).toEqual(control!.context);
    expect(taught!.lessons).toBe(2);
    expect(control!.lessons).toBe(0);
    if (!taught || !("policy" in taught)) throw new Error("missing taught policy");
    expect(trace!.policy.evaluations).toMatchObject(
      taught.policy.evaluations.map(({ evaluation }) => ({
        evaluatorVersion: evaluation.evaluatorVersion,
        artifactHash: evaluation.binding.artifactHash,
      })),
    );
    await recordScripted(trace!, control!);
  },
  timeLimit(60_000),
);
