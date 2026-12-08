import { it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";
import { withNativeParityOwner } from "./world-owner/native-parity.js";
import { elderKitPack } from "./world-owner/native-teaching.js";
import { recordVisibleShelterLesson } from "./world-owner/visible-shelter-lesson.js";

const file = "apps/runtime/test/elder-shelter-choice.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "runs the taught kit with two visible shelters",
  () => runNativeWorldOwnerProcess(file, elderKitPack, { inheritOutput: true }),
  120000,
);
it.skipIf(!isNativeWorldOwnerChild())(
  "explains the taught kit’s Cedar Hollow destination through its firsthand porch revision",
  () =>
    withNativeParityOwner((owner) => recordVisibleShelterLesson(owner, true), {
      ruleExecution: "on",
    }),
  120000,
);
