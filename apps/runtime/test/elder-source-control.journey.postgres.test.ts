import { it } from "vitest";
import { recordMatchedPorchLesson } from "./world-owner/matched-porch-lesson.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";
import { withNativeParityOwner } from "./world-owner/native-parity.js";
import { elderKitPack } from "./world-owner/native-teaching.js";

it.skipIf(isNativeWorldOwnerChild())(
  "runs the kit’s matched first visit without an elder lesson",
  () =>
    runNativeWorldOwnerProcess(
      "apps/runtime/test/elder-source-control.journey.postgres.test.ts",
      elderKitPack,
    ),
  120_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "traces the untaught kit’s porch score to its firsthand visit",
  () =>
    withNativeParityOwner((owner) => recordMatchedPorchLesson(owner, false), {
      ruleExecution: "on",
    }),
  120000,
);
