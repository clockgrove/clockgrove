import { elderKitJourney } from "./world-owner/elder-kit-journey.js";
import { recordVisibleShelterLesson } from "./world-owner/visible-shelter-lesson.js";

const file = "apps/runtime/test/elder-shelter-control.journey.postgres.test.ts";
elderKitJourney(
  file,
  "runs the no-teaching kit with two visible shelters",
  "explains the control kit’s porch destination through its firsthand porch revision",
  (owner) => recordVisibleShelterLesson(owner, false),
  { consolidation: true, inheritOutput: true },
);
