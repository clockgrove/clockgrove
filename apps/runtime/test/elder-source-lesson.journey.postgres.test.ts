import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { elderSourceLesson } from "./world-owner/elder-source-lesson.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
} from "./world-owner/native-harness.js";
import { withNativeParityOwner } from "./world-owner/native-parity.js";
import { elderKitPack } from "./world-owner/native-teaching.js";

const porch = "fixture.porch";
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
    withNativeParityOwner(
      async (owner) => {
        await owner.reset();
        const taught = await elderSourceLesson(owner, true);
        await owner.reset();
        const control = await elderSourceLesson(owner, false);
        expect(taught.history).toEqual(control.history);
        expect(taught.context).toEqual(control.context);
        expect(taught.choice.simulationTime).toBe(control.choice.simulationTime);
        expect(taught.choice.selectedAction).toEqual({
          kind: "seek-shelter",
          targetObjectId: porch,
        });
        expect(taught.choice.selectedAction).toEqual(control.choice.selectedAction);
        for (const [run, confidence, score] of [
          [taught, "1225", "60230000"],
          [control, "7500", "79055000"],
        ] as const) {
          expect(run.choice.porch.features).toContainEqual({
            name: "expectation",
            value: confidence,
          });
          expect(run.choice.porch.score).toBe(score);
        }
        const ordinaryFeatures = (row: typeof taught) =>
          row.choice.porch.features.filter((f) => f.name !== "expectation");
        expect(ordinaryFeatures(taught)).toEqual(ordinaryFeatures(control));
        const output = process.env.CLOCKGROVE_ELDER_SOURCE_OBSERVATIONS;
        if (output)
          await writeFile(output, JSON.stringify({ ...taught, control }, null, 2), { mode: 0o600 });
      },
      { ruleExecution: "on" },
    ),
  120_000,
);
