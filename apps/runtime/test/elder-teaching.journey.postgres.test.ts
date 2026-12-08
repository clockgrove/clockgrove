import { expect, it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";
import { reportNativeParity, withNativeParityOwner } from "./world-owner/native-parity.js";
import { elderKitPack, nativeTeachingLesson } from "./world-owner/native-teaching.js";

const file = "apps/runtime/test/elder-teaching.journey.postgres.test.ts";

it.skipIf(isNativeWorldOwnerChild())(
  "runs the witnessed lesson through real elder and kit Talk sessions",
  () => runNativeWorldOwnerProcess(file, elderKitPack),
  120_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "checks each rainy decision, physical witness and revision from the journal",
  async () => {
    await withNativeParityOwner(
      async (owner) => {
        expect(
          reportNativeParity(
            await nativeTeachingLesson(owner, process.env.CLOCKGROVE_LEARNING_OBSERVATIONS),
          ),
        ).toEqual([]);
      },
      { ruleExecution: "on" },
    );
  },
  120_000,
);
