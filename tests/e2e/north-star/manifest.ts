import { decodeCanonicalNode } from "@clockgrove/application";
import { type DocumentVersionView, decodeRecordedWhy, decodeRunWalk } from "@clockgrove/contracts";
import { expect } from "vitest";
import {
  canonicalResponse,
  type NativeWorldOwner,
} from "../../../apps/runtime/test/world-owner/native-harness.js";
import type { northStarLearning } from "../../../apps/runtime/test/world-owner/north-star-learning.js";
import { readEvidence } from "../../../apps/runtime/test/world-owner/north-star-reads.js";
import schema from "./manifest.schema.json" with { type: "json" };
import { recordTrace } from "./record.js";

type Run = Awaited<ReturnType<typeof northStarLearning>>;
function decision({ choice, captured }: Run) {
  const { actor, commandId, draftIndex, simulationTime, selectedAction } = choice;
  if (selectedAction.kind !== "seek-shelter") throw new Error("missing shelter choice");
  return {
    observationId: captured.observation.observationId,
    actor,
    commandId,
    draftIndex,
    simulationTime,
    target: selectedAction.targetObjectId,
  };
}

export async function traceLearning(owner: NativeWorldOwner, run: Run) {
  if (!("policy" in run)) throw new Error("no adoption");
  const { scope, captured, shelter, food, guide, policy, research, consolidation } = run;
  const { tenantId, worldId, timelineId } = scope;
  const post = async (route: string, input: object) => {
    const result = await owner.request(
      `/v1/runtime/${route}`,
      { ...scope, ...input },
      "outsider-session-token",
    );
    expect(result.status, route).toBe(200);
    return result.body;
  };
  const { sourceCommandId: commandId } = shelter.elderDirect;
  const why = decodeRecordedWhy(await post("why", { version: 1, commandId }));
  const elder = why.traces.drafts.find(
    (d) => d.objectId === shelter.elderDirect.actor && d.selectedAction.kind === "seek-shelter",
  );
  expect(elder?.candidates[0]?.features).toContainEqual({ name: "rain", value: "9000" });
  const lesson = ({
    actor,
    sourceEventId,
    perceptionId,
    episodeId,
    beliefId,
    beliefEventId,
    revision,
  }: typeof shelter.elderDirect) => ({
    actor,
    sourceEventId,
    perceptionId,
    episodeId,
    beliefId,
    beliefEventId,
    revision,
  });
  const learning = {
    shelter: lesson(shelter.elderDirect),
    food: lesson(food.elderDirect),
    shelterTestimony: lesson(shelter.kitTestimony!),
    foodTestimony: lesson(food.kitTestimony!),
    revisit: lesson(shelter.kitRevisit),
    exception: lesson(food.depleted![0]!),
  };
  const { weatherEventId, interpretation } = captured;
  const search = [];
  for (const eventId of [
    weatherEventId,
    ...Object.values(learning).map((l) => l.sourceEventId),
    policy.preview.selectedEventId,
  ]) {
    const raw = await post("causal-chain", { schemaVersion: 1, eventId });
    const { event } = decodeCanonicalNode(canonicalResponse(raw)) as {
      event: { eventId: string; commandId: string; type: string };
    };
    expect(event.eventId).toBe(eventId);
    search.push({ eventId, commandId: event.commandId, type: event.type });
  }
  expect(search[0]?.commandId).toBe(interpretation.commandId);
  const {
    run_id: runId,
    call_id: callId,
    effect_id: effectId,
    result_artifact_id: resultArtifactId,
  } = research.effect;
  const walk = decodeRunWalk(
    await post("runs/inspect", {
      version: 1,
      sessionId: research.sessionId,
      messageId: "north-star-research",
    }),
  );
  const lookup = walk.runs.find((r) => r.runId === runId);
  expect(lookup?.sessionId).toBe(research.sessionId);
  const completed = walk.runs.find((r) =>
    r.steps.some((s) => s.kind === "tool_execution" && s.toolEvidence?.callId === callId),
  );
  expect(
    completed?.steps.find((s) => s.toolEvidence?.callId === callId && s.kind === "tool_execution")
      ?.toolEvidence,
  ).toMatchObject({
    callId,
    effectId,
    resultArtifactId,
    status: "succeeded",
  });
  const { editions } = run.authored as { editions: DocumentVersionView[] };
  const skill = {
    documentId: editions[0]!.documentId,
    versions: editions.map(({ version, runId }) => ({ version, runId })),
    compiledVersion: 3,
  };
  const { reading } = guide;
  const guides = {
    readingId: reading.episodeId,
    grantEventId: reading.guide.grantEventId,
    editions: run.guides.map((g, i) => ({
      documentId: g.document_id,
      version: g.version,
      consolidationId: g.summary_evidence.consolidationId,
      cites:
        i === 0
          ? [learning.food.episodeId, learning.food.beliefEventId]
          : [reading.episodeId, learning.exception.episodeId],
    })),
  };
  const maintenance = {
    eventId: consolidation.eventId,
    episodeId: consolidation.payload.episodeId,
    consolidationId: consolidation.payload.consolidationId,
  };
  const { jobId, bindingId, preview, counterfactual } = policy;
  const adopted = await readEvidence(owner, "world", async (client) => {
    const rows = async (sql: string, ...keys: unknown[]) =>
      (await client.query(sql, [tenantId, worldId, timelineId, ...keys])).rows;
    const where = "tenant_id=$1 AND world_id=$2 AND timeline_id=$3";
    const ids = [
      guides.readingId,
      guides.grantEventId,
      maintenance.eventId,
      ...Object.values(learning).flatMap((l) => [l.perceptionId, l.episodeId, l.beliefEventId]),
    ];
    const cognition = (await rows(
      `SELECT event_id,payload FROM clockgrove.cognitive_events WHERE ${where} AND event_id=ANY($4::text[])`,
      ids,
    )) as { event_id: string; payload: unknown }[];
    expect(cognition.map((e) => e.event_id).sort()).toEqual(ids.sort());
    for (const l of Object.values(learning)) {
      expect(cognition.find((e) => e.event_id === l.beliefEventId)?.payload).toMatchObject({
        beliefId: l.beliefId,
        revision: l.revision,
        episodeId: l.episodeId,
      });
    }
    for (const g of guides.editions) {
      expect(
        await rows(
          `SELECT summary_evidence->>'consolidationId' AS job FROM clockgrove.actor_document_versions WHERE ${where} AND document_id=$4 AND version=$5`,
          g.documentId,
          g.version,
        ),
      ).toEqual([{ job: g.consolidationId }]);
    }
    const binding = await rows(
      `SELECT b.source_document_id AS "documentId", b.source_version AS version
     FROM clockgrove.actor_policy_bindings b JOIN clockgrove.actor_document_versions v
     ON (b.tenant_id,b.world_id,b.timeline_id,b.actor_id,b.source_document_id,b.source_version) =
        (v.tenant_id,v.world_id,v.timeline_id,v.actor_id,v.document_id,v.version)
     WHERE b.tenant_id=$1 AND b.world_id=$2 AND b.timeline_id=$3 AND b.binding_id=$4 AND v.change_set_id=$5`,
      bindingId,
      `distillation:${jobId}`,
    );
    expect(binding).toMatchObject([{ version: 1 }]);
    expect(
      await rows(
        `SELECT version FROM clockgrove.actor_document_versions WHERE ${where} AND document_id=$4 AND version=$5`,
        skill.documentId,
        skill.compiledVersion,
      ),
    ).toEqual([{ version: 3 }]);
    const jobs = [
      jobId,
      maintenance.consolidationId,
      ...guides.editions.map((g) => g.consolidationId),
    ];
    const committed = (await rows(
      `SELECT consolidation_id FROM clockgrove.consolidation_jobs WHERE ${where} AND state='committed' AND consolidation_id=ANY($4::text[])`,
      jobs,
    )) as { consolidation_id: string }[];
    expect(committed.map((row) => row.consolidation_id).sort()).toEqual([...new Set(jobs)].sort());
    const training = (await rows(
      `SELECT vote.event_id, vote.declared_routine->'source' AS source
      FROM clockgrove.consolidation_wake_inputs w JOIN clockgrove.consolidation_jobs j
      USING(tenant_id,world_id,timeline_id,actor_id,consolidation_id)
      CROSS JOIN LATERAL clockgrove.consolidation_wake_window(w.world_id,w.timeline_id,w.actor_id,
        j.simulation_time,cardinality(w.event_ids),w.event_ids) vote
      WHERE w.tenant_id=$1 AND w.world_id=$2 AND w.timeline_id=$3 AND w.consolidation_id=$4`,
      jobId,
    )) as { event_id: string; source: unknown }[];
    for (const vote of training)
      expect(vote.source).toMatchObject({
        documentId: skill.documentId,
        version: skill.compiledVersion,
      });
    const trainingEventIds = training.map((vote) => vote.event_id);
    expect(trainingEventIds).toContain(preview.selectedEventId);
    return { ...(binding[0] as object), trainingEventIds };
  });
  const evaluations = policy.evaluations.map(({ evaluation, run: r }) => {
    const step = r.steps.find((s) => s.kind === "policy_evaluation")!;
    return {
      runId: r.runId,
      evaluationId: step.evaluationId,
      step: step.step,
      inputArtifactId: step.input?.artifactId,
      inputManifest: evaluation.inputManifest,
      outcome: evaluation.outcome,
    };
  });
  const [covered, novel] = policy.evaluations;
  const shadow = covered!.run.steps.find((s) => s.kind === "policy_shadow")!;
  const fallback = novel!.run.steps.find((s) => s.kind === "model_attempt")!;
  expect(counterfactual).toMatchObject({
    previewTimelineId: preview.branchTimelineId,
    actual: {
      trace: { draftIndex: run.choice.draftIndex, selectedAction: run.choice.selectedAction },
    },
    hypothetical: {
      trace: {
        candidates: expect.arrayContaining([
          expect.objectContaining({
            features: expect.arrayContaining([{ name: "hunger", value: "3500" }]),
          }),
        ]),
      },
    },
  });
  for (const [route, input] of [
    ["causal-chain", { schemaVersion: 1, eventId: weatherEventId }],
    ["runs/inspect", { version: 1, runId }],
  ] as const) {
    expect((await owner.request(`/v1/runtime/${route}`, { ...scope, ...input })).status).toBe(403);
  }
  return {
    route: "scripted",
    provider: "captured",
    scope,
    rain: {
      provenance: captured.captureKind,
      observation: captured.observation,
      commandId: interpretation.commandId,
      weatherEventId,
    },
    elderWhy: { commandId, draftIndex: elder!.draftIndex, actor: elder!.objectId },
    learning,
    maintenance,
    learner: decision(run),
    skill,
    research: {
      provenance: research.provenance,
      sessionId: research.sessionId,
      executionRunId: completed!.runId,
      runId,
      callId,
      effectId,
      resultArtifactId,
    },
    policy: {
      jobId,
      bindingId,
      adopted,
      evaluations,
      shadow: { runId: covered!.run.runId, step: shadow.step, result: shadow.outcomeCode },
      fallback: { runId: novel!.run.runId, step: fallback.step, status: fallback.status },
    },
    guides,
    search,
    preview,
    counterfactual,
  };
}

export async function recordScripted(
  trace: Awaited<ReturnType<typeof traceLearning>>,
  control: Run,
) {
  const manifest = { ...trace, control: decision(control) };
  expect(manifest.learner.observationId).toBe(manifest.rain.observation.observationId);
  await recordTrace(schema, manifest);
}
