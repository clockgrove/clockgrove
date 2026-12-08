import { expect, it } from "vitest";
import { prepareGuideReaders } from "./world-owner/guide-talk.js";
import { placeAuthorTrustBeyondPage } from "./world-owner/guide-trust-page.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { elderKitPack } from "./world-owner/native-teaching.js";
import { openSharedRainGuide } from "./world-owner/open-shared-rain-guide.js";

const file = "apps/runtime/test/field-guide-overflow-trust.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "a shared guide uses the recipient’s existing trust in its author beyond the default relationship page",
  () => runNativeWorldOwnerProcess(file, elderKitPack, { prepare: prepareGuideReaders }),
  120_000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "weights the read by the kit’s actual directed trust after 256 unrelated edges",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const { actorId, command, documentId, kitSession, use } = await openSharedRainGuide(
          owner,
          1,
        );
        await placeAuthorTrustBeyondPage(owner, "fixture.keeper", actorId);
        expect(await use(kitSession, "guide.read", { documentId, version: 1 })).toMatchObject({
          status: "succeeded",
        });
        await command("world.weather.set", { schemaVersion: 2, rainIntensity: 8000 });
        const belief =
          await owner.sql(`SELECT payload->>'confidence' FROM clockgrove.cognitive_events
      WHERE actor_id='fixture.keeper' AND event_type='BeliefRevised' AND
      payload->'proposition'->>'subject'='fixture.den' AND payload->'provenance'->>'acquisition'='testimony'`);
        // A 7500-confidence claim weighted by the known magnitude 200 is 150. Stranger weighting gives 3750.
        expect(belief).toBe("150");
      },
      { ruleExecution: "on" },
    );
  },
  120_000,
);
