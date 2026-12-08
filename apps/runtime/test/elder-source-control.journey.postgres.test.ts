import { elderKitJourney } from "./world-owner/elder-kit-journey.js";
import { recordMatchedPorchLesson } from "./world-owner/matched-porch-lesson.js";

elderKitJourney(
  "apps/runtime/test/elder-source-control.journey.postgres.test.ts",
  "runs the kit’s matched first visit without an elder lesson",
  "traces the untaught kit’s porch score to its firsthand visit",
  (owner) => recordMatchedPorchLesson(owner, false),
  { consolidation: true },
);
