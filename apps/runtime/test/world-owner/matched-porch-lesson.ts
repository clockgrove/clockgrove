import { writeFile } from "node:fs/promises";
import { expect } from "vitest";
import { elderSourceLesson } from "./elder-source-lesson.js";
import type { NativeWorldOwner } from "./native-harness.js";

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
  const path = process.env.CLOCKGROVE_ELDER_SOURCE_OBSERVATIONS;
  if (path)
    await writeFile(`${path}.${taught ? "taught" : "control"}.json`, JSON.stringify(run, null, 2), {
      mode: 0o600,
    });
}
