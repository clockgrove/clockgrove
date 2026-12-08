import { writeFile } from "node:fs/promises";
import { expect } from "vitest";
import { elderSourceLesson } from "./elder-source-lesson.js";
import type { NativeWorldOwner } from "./native-harness.js";

import { recordWave6Observation } from "./wave6-evidence.js";

export async function recordMatchedPorchLesson(owner: NativeWorldOwner, taught: boolean) {
  const run = await elderSourceLesson(owner, taught);
  expect(run.choice.selectedAction).toEqual({
    kind: "seek-shelter",
    targetObjectId: "fixture.porch",
  });
  expect(run.choice.porch.features).toContainEqual({
    name: "expectation",
    value: taught ? "1225" : "7500",
  });
  expect(run.choice.porch.score).toBe(taught ? "60230000" : "79055000");
  if (run.shelter.kitTestimony) {
    const observations = [run.shelter.elderDirect, run.shelter.kitTestimony].map((row) => ({
      label: row.epistemic,
      sourceEventId: row.sourceEventId,
    }));
    expect(observations.map((row) => row.label)).toEqual(["direct", "hearsay"]);
    await recordWave6Observation("epistemicProvenance", {
      file: "apps/runtime/test/elder-source-lesson.journey.postgres.test.ts",
      fullName:
        "joins the elder's direct evidence to the kit's attributed lesson and their later revisions",
      evidence: { observations },
    });
  }
  const path = process.env.CLOCKGROVE_ELDER_SOURCE_OBSERVATIONS;
  if (path)
    await writeFile(`${path}.${taught ? "taught" : "control"}.json`, JSON.stringify(run, null, 2), {
      mode: 0o600,
    });
}
