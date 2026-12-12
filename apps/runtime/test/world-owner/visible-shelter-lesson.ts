import { writeFile } from "node:fs/promises";
import { expect } from "vitest";
import type { elderSourceLesson } from "./elder-source-lesson.js";

export async function recordVisibleShelterLesson(
  run: Awaited<ReturnType<typeof elderSourceLesson>>,
  taught: boolean,
) {
  const cedar = "fixture.cedar-hollow";
  const scored = run.choice.candidates.find(
    (row) => row.action.kind === "seek-shelter" && row.action.targetObjectId === cedar,
  );
  expect(scored?.excludedReason).toBeNull();
  expect(scored?.features).toContainEqual({ name: "perceived", value: "10000" });
  expect(run.exposure?.map((event) => event.type)).toEqual([
    "movement.started",
    "movement.completed",
  ]);
  expect(BigInt(run.exposure!.at(-1)!.time)).toBeLessThan(BigInt(run.choice.simulationTime));
  const porch = BigInt(run.choice.porch.score),
    alternative = BigInt(scored!.score);
  if (taught) expect(porch).toBeLessThan(alternative);
  else expect(porch).toBeGreaterThan(alternative);
  expect(run.choice.selectedAction).toEqual({
    kind: "seek-shelter",
    targetObjectId: taught ? cedar : "fixture.porch",
  });
  const output = process.env.CLOCKGROVE_ELDER_SHELTER_OBSERVATIONS;
  if (output)
    await writeFile(
      `${output}.${taught ? "taught" : "control"}.json`,
      JSON.stringify(run, null, 2),
      { mode: 0o600 },
    );
}
