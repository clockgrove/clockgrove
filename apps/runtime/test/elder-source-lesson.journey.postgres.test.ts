import { elderKitJourney } from "./world-owner/elder-kit-journey.js";
import { recordMatchedPorchLesson } from "./world-owner/matched-porch-lesson.js";

elderKitJourney(
  "apps/runtime/test/elder-source-lesson.journey.postgres.test.ts",
  "runs the elder's own evidence through the kit's Talk session",
  "joins the elder's direct evidence to the kit's attributed lesson and their later revisions",
  (owner) => recordMatchedPorchLesson(owner, true),
  { consolidation: true },
);
