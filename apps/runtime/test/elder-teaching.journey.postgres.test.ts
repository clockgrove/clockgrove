import { expect } from "vitest";
import { elderKitJourney } from "./world-owner/elder-kit-journey.js";
import { reportNativeParity } from "./world-owner/native-parity.js";
import { nativeTeachingLesson } from "./world-owner/native-teaching.js";

const file = "apps/runtime/test/elder-teaching.journey.postgres.test.ts";

elderKitJourney(
  file,
  "runs the witnessed lesson through real elder and kit Talk sessions",
  "checks each rainy decision, physical witness and revision from the journal",
  async (owner) => {
    expect(
      reportNativeParity(
        await nativeTeachingLesson(owner, process.env.CLOCKGROVE_LEARNING_OBSERVATIONS),
      ),
    ).toEqual([]);
  },
  { consolidation: true },
);
