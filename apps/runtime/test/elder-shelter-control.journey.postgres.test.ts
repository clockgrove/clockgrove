import { it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";
import { withNativeParityOwner } from "./world-owner/native-parity.js";
import { elderKitPack } from "./world-owner/native-teaching.js";
import { recordVisibleShelterLesson } from "./world-owner/visible-shelter-lesson.js";

const file = "apps/runtime/test/elder-shelter-control.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "runs the no-teaching kit with two visible shelters",
  () => runNativeWorldOwnerProcess(file, elderKitPack, { inheritOutput: true }),
  120000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "explains the control kit’s porch destination through its firsthand porch revision",
  () =>
    withNativeParityOwner((owner) => recordVisibleShelterLesson(owner, false), {
      ruleExecution: "on",
    }),
  120000,
);
