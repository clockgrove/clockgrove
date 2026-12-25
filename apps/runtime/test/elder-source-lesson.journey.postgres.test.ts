// test-tier: 2
// test-seconds: 34
// test-claim: Joins the elder's direct shelter and food evidence to the kit's attributed teaching,
//   firsthand visit and both actors' later food revisions
// test-reason: The aged PostgreSQL fixture runs the full sequence of public physical and Talk
//   commands with the native owner and post-commit cognition.

import { it } from "vitest";
import { recordMatchedPorchLesson } from "./world-owner/matched-porch-lesson.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";
import { withNativeParityOwner } from "./world-owner/native-parity.js";
import { elderKitPack } from "./world-owner/native-teaching.js";

it.skipIf(isNativeWorldOwnerChild())(
  "runs the elder's own evidence through the kit's Talk session",
  () =>
    runNativeWorldOwnerProcess(
      "apps/runtime/test/elder-source-lesson.journey.postgres.test.ts",
      elderKitPack,
    ),
  120_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "joins the elder's direct evidence to the kit's attributed lesson and their later revisions",
  () =>
    withNativeParityOwner((owner) => recordMatchedPorchLesson(owner, true), {
      ruleExecution: "on",
    }),
  120000,
);
