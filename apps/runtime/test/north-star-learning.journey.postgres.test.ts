import { expect, it } from "vitest";
import { truthOf } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { northStarLearning } from "./world-owner/north-star-learning.js";

const file = "apps/runtime/test/north-star-learning.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "links captured rain to taught and control shelter choices",
  () =>
    runNativeWorldOwnerProcess(file, "fixture/reference+north-star-learning", {
      queues: true,
      inheritOutput: true,
      prepare: async (fixture) => {
        await truthOf(
          fixture,
        )(`UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-ingest','runtime:world-operate','runtime:world-command','runtime:world-inspect','runtime:world-observe'])),privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","operator_evidence","conversation"]}';
  INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) SELECT DISTINCT tenant_id,'principal-outsider' FROM clockgrove.world_memberships;
  INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
  SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-inspector','persona-inspector',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='principal-runtime';`);
      },
    }),
  60000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "retains teaching testimony, revised skill and native consolidation from one captured storm",
  () =>
    withNativeWorldOwner(
      async (owner) => {
        const taught = await northStarLearning(owner, true);
        await owner.reset();
        const control = await northStarLearning(owner, false);
        expect(taught.history).toEqual(control.history);
        expect(taught.choice.simulationTime).toBe(control.choice.simulationTime);
        expect(taught.context).toEqual(control.context);
        expect(taught.lessons).toBe(2);
        expect(control.lessons).toBe(0);
      },
      { ruleExecution: "on", consolidation: true },
    ),
  60000,
);
