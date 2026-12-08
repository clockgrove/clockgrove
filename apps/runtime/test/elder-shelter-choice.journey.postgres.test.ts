import { elderKitJourney } from "./world-owner/elder-kit-journey.js";
import { recordVisibleShelterLesson } from "./world-owner/visible-shelter-lesson.js";

const file = "apps/runtime/test/elder-shelter-choice.journey.postgres.test.ts";
elderKitJourney(
  file,
  "runs the taught kit with two visible shelters",
  "explains the taught kit’s Cedar Hollow destination through its firsthand porch revision",
  (owner) => recordVisibleShelterLesson(owner, true),
  { consolidation: true, inheritOutput: true },
);
