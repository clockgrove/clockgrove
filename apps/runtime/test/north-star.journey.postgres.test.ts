import { it } from "vitest";
import { recordModelOff } from "../../../tests/e2e/north-star/model-off.js";
import { truthOf } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { northStarRainDecision } from "./world-owner/north-star.js";

const file = "apps/runtime/test/north-star.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "captures north-star rain through the native ingestion workflow",
  () =>
    runNativeWorldOwnerProcess(file, "fixture/reference+north-star", {
      queues: true,
      prepare: async (fixture) => {
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-ingest','runtime:world-operate','runtime:world-command','runtime:world-inspect','runtime:world-observe','runtime:world-author'])),
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","operator_evidence"]}' WHERE principal_id='principal-runtime'`,
        );
      },
    }),
  // testing.md: allow setup plus the full 30-second ingestion poll.
  60000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "links captured source, clock mapping and attributed weather command",
  () =>
    withNativeWorldOwner(
      async (owner) => {
        await recordModelOff(owner, await northStarRainDecision(owner));
      },
      { ruleExecution: "on", modelRoutes: false },
    ),
  // testing.md: allow setup plus the full 30-second ingestion poll.
  60000,
);
