import { it } from "vitest";
import { captureNorthStarRain } from "../../../tests/e2e/north-star/captured-rain.js";
import { truthOf } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/north-star.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "captures north-star rain through the native ingestion workflow",
  () =>
    runNativeWorldOwnerProcess(file, "fixture/reference+north-star", {
      queues: true,
      prepare: async (fixture) => {
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-ingest','runtime:world-operate','runtime:world-command'])) WHERE principal_id='principal-runtime'`,
        );
      },
    }),
  // testing.md: allow setup plus the full 30-second ingestion poll.
  60000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "links captured source, clock mapping and attributed weather command",
  () => withNativeWorldOwner(captureNorthStarRain),
  // testing.md: allow setup plus the full 30-second ingestion poll.
  60000,
);
