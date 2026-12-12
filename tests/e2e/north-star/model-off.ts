import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Ajv } from "ajv";
import { expect } from "vitest";
import type { NativeWorldOwner } from "../../../apps/runtime/test/world-owner/native-harness.js";
import type { northStarRainDecision } from "../../../apps/runtime/test/world-owner/north-star.js";
import { northStarPreview } from "../../../apps/runtime/test/world-owner/north-star-preview.js";
import schema from "./model-off.schema.json" with { type: "json" };

export async function recordModelOff(
  owner: NativeWorldOwner,
  {
    captured,
    decisionCommandId,
    decisions,
    learning,
  }: Awaited<ReturnType<typeof northStarRainDecision>>,
) {
  const preview = await northStarPreview(owner, "local-reader-session");
  const comparison = await owner.request("/v1/runtime/why/counterfactual", {
    version: 1,
    ...owner.scope,
    commandId: decisionCommandId,
    draftIndex: decisions[0]!.draftIndex,
    previewTimelineId: preview.branchTimelineId,
    interventions: [{ kind: "need", need: "hunger", value: 3500 }],
  });
  expect(comparison.status).toBe(200);
  expect(comparison.body).toMatchObject({
    status: "compared",
    actual: { label: "actual", trace: decisions[0] },
    hypothetical: { label: "hypothetical" },
  });
  const attempts = await owner.sql(
    "SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'",
  );
  expect(attempts).toBe("0");
  const manifest = {
    route: "model-off",
    preview,
    counterfactual: comparison.body,
    timelineId: owner.scope.timelineId,
    provenance: captured.captureKind,
    observationId: captured.observation.observationId,
    weatherEventId: captured.weatherEventId,
    why: { commandId: decisionCommandId, drafts: decisions },
    sourceEventId: learning.sourceEventId,
    perceptionId: learning.perception.perceptionId,
    episodeId: learning.episode.episodeId,
    beliefEventId: learning.beliefEventId,
    beliefId: learning.belief.beliefId,
    revision: learning.belief.revision,
    abstentions: [
      [6, "teaching"],
      [7, "testimony"],
      [8, "lesson consolidation"],
      [9, "taught choice and skill revision"],
      [13, "actor research"],
      [14, "policy adoption and reuse"],
      [15, "novelty fallback and shadow"],
      [16, "guide publication, sharing and revision"],
    ].map(([step, activity]) => ({ step, activity, status: "abstained", reason: "model-off" })),
  };
  const validate = new Ajv().compile(schema);
  const valid = validate(manifest);
  expect(valid, JSON.stringify(validate.errors)).toBe(true);
  const directory = process.env.NORTH_STAR_TRACE_DIR;
  if (directory) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, "model-off.json"), JSON.stringify(manifest), { mode: 0o600 });
  }
}
