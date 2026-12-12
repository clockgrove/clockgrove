import { decodeCanonicalNode, openConsolidation, runConsolidation } from "@clockgrove/application";
import { type BoundPolicyEvaluation, decodeRunWalk } from "@clockgrove/contracts";
import { DEFAULT_BELIEF_POLICY, DEFAULT_CONSOLIDATION_POLICY } from "@clockgrove/kernel";
import { expect } from "vitest";
import { consolidationStoreFor } from "../../../apps/runtime/src/consolidation.js";
import {
  configurePolicyWake,
  triageAnswer,
} from "../../../apps/runtime/test/policy-wake-fixture.js";
import {
  advanceCommand,
  northStarMinimumChoices,
} from "../../../apps/runtime/test/world-fixture.js";
import { forkAsFixtureMember } from "../../../apps/runtime/test/world-owner/fork.js";
import type { NativeWorldOwner } from "../../../apps/runtime/test/world-owner/native-harness.js";
import { NativeDriver } from "../../../apps/runtime/test/world-owner/native-parity.js";

export async function northStarPolicy(
  owner: NativeWorldOwner,
  sources: { beliefId: string; commandId: string; draftIndex: number },
) {
  const actorId = "fixture.keeper";
  const partition = async () =>
    JSON.parse(
      await owner.sql(
        `SELECT json_build_object('time',simulation_time::text,'revision',revision::text)::text FROM clockgrove.partition_states WHERE timeline_id='${owner.scope.timelineId}'`,
      ),
    ) as { time: string; revision: string };
  const id = "north-star-leave-cover";
  const start = await partition();
  const time = BigInt(start.time);
  const moved = await owner.submit({
    ...advanceCommand(owner.world, id, time, BigInt(start.revision)),
    type: "movement.replan",
    payload: {
      schemaVersion: 1,
      objectId: actorId,
      at: time,
      destination: {
        kind: "pose",
        pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [12000n, 8000n] },
      },
      unitsPerSecond: 1000n,
    },
  });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  const arrival = advanceCommand(owner.world, `${id}-arrival`, time + 12001n, null);
  expect((await owner.submit(arrival)).status).toBe(200);
  await new NativeDriver(owner, Promise.resolve(), true).settle();
  expect(
    await owner.sql(
      "SELECT to_node FROM clockgrove.graph_edges WHERE from_node='fixture.keeper' AND edge_type='located-in' AND valid_to IS NULL",
    ),
  ).toBe(owner.scope.spaceId);
  const credential = "outsider-session-token";
  const post = (path: string, fields: object) =>
    owner.request(path, { version: 1, ...owner.scope, ...fields }, credential);
  const wakes = await configurePolicyWake(owner, undefined, actorId, credential);
  const { configuration, post: activation, wake } = wakes;
  const lesson = JSON.parse(
    await owner.sql(
      `SELECT json_build_object('revision',revision,'confidence',confidence)::text FROM clockgrove.actor_beliefs WHERE actor_id='fixture.keeper' AND belief_id='${sources.beliefId}'`,
    ),
  );
  const beliefRef = `learned:${sources.beliefId}@${lesson.revision}`;
  const targetObjectId = "fixture.cedar-hollow";
  const band = String(Math.min(3, Math.floor(lesson.confidence / 2500)));
  const table = {
    schemaVersion: 1,
    inputs: [
      { kind: "belief-confidence", name: "lesson", beliefRef, bands: [band] },
      { kind: "perceived", name: "nearby", targetObjectId, bands: ["yes", "no"] },
    ],
    rules: [
      {
        when: [
          { field: "nearby", band: "yes" },
          { field: "lesson", band },
        ],
        proposal: { kind: "stay" },
      },
    ],
    fallback: "return-to-cognition",
  };
  const header = await owner.sql(
    "SELECT v.content FROM clockgrove.actor_documents d JOIN clockgrove.actor_document_versions v ON (v.tenant_id,v.document_id,v.version)=(d.tenant_id,d.document_id,d.current_version) WHERE d.actor_id='fixture.keeper' AND d.path='skills/rain-shelter/SKILL.md'",
  );
  const content = `${header}\n## Compiled policy\n\`\`\`json\n${JSON.stringify(table)}\n\`\`\`\n`;
  const authored = await post("/v1/runtime/talk", {
    sessionId: configuration.sessionId,
    messageId: "north-star-compiled-skill",
    text: `fixture:propose skills/rain-shelter/SKILL.md\n${content}`,
  });
  expect(authored.status, JSON.stringify(authored.body)).toBe(200);
  process.env.WAKE_TRIAGE_CONFIG = JSON.stringify({ dailyBudgetMicrousd: 100000 });
  const length = northStarMinimumChoices + 1;
  process.env.NATIVE_WAKE_TRIAGE_SCRIPT = JSON.stringify(
    Array.from({ length }, () => triageAnswer("compiled_routine")),
  );
  try {
    await owner.replace();
  } finally {
    delete process.env.WAKE_TRIAGE_CONFIG;
    delete process.env.NATIVE_WAKE_TRIAGE_SCRIPT;
  }
  for (let index = 0; index < northStarMinimumChoices; index++)
    await wake(`north-star-train-${index}`);
  const scope = { ...owner.scope, actorId };
  const jobId = await owner.withSqlClient(async (client) => {
    const ports = {
      store: consolidationStoreFor(client, "local"),
      policy: {
        ...DEFAULT_CONSOLIDATION_POLICY,
        distillationMinimumChoices: northStarMinimumChoices,
      },
      beliefPolicy: DEFAULT_BELIEF_POLICY,
      decider: undefined,
    };
    const simulationTime = Number((await partition()).time);
    const opened = await openConsolidation(ports, { scope, simulationTime });
    if (opened.status !== "opened") throw new Error(opened.status);
    const job = await runConsolidation(ports, scope, opened.job.consolidationId);
    expect(job.state).toBe("committed");
    return opened.job.consolidationId;
  });
  const bindingId = `distilled:${jobId}`;
  const preview = await forkAsFixtureMember(owner, "north-star-counterfactual");
  const comparison = await post("/v1/runtime/why/counterfactual", {
    commandId: sources.commandId,
    draftIndex: sources.draftIndex,
    previewTimelineId: preview.branchTimelineId,
    interventions: [{ kind: "need", need: "hunger", value: 3500 }],
  });
  expect(comparison.status, JSON.stringify(comparison.body)).toBe(200);
  expect(comparison.body).toMatchObject({
    status: "compared",
    actual: { label: "actual" },
    hypothetical: { label: "hypothetical" },
  });
  const evaluations = [];
  for (const root of ["north-star-covered", "north-star-novel"]) {
    const covered = root === "north-star-covered";
    if (!covered) {
      const current = await partition();
      const retired = await owner.submit({
        ...advanceCommand(
          owner.world,
          "north-star-remove-cedar",
          BigInt(current.time),
          BigInt(current.revision),
        ),
        type: "object.retire",
        payload: { schemaVersion: 1, objectId: targetObjectId, disposition: "discard" },
      });
      expect(retired.status, JSON.stringify(retired.body)).toBe(200);
    }
    await wake(root);
    const runId = await owner.sql(
      `SELECT run_id FROM clockgrove.agent_runs WHERE input_message_id=(SELECT 'activation:' || activation_id FROM clockgrove.actor_activations WHERE causal_root='${root}')`,
    );
    const inspected = await post("/v1/runtime/runs/inspect", { runId });
    expect(inspected.status, JSON.stringify(inspected.body)).toBe(200);
    const run = decodeRunWalk(inspected.body).runs.find((run) => run.runId === runId)!;
    const step = run.steps.find((step) => step.kind === "policy_evaluation")!;
    const evaluation = decodeCanonicalNode(
      JSON.parse(step.input!.text!)[1],
    ) as BoundPolicyEvaluation;
    expect(evaluation.binding.bindingId).toBe(bindingId);
    expect(evaluation.inputManifest).toEqual({
      schemaVersion: 1,
      values: covered ? { lesson: lesson.confidence, nearby: true } : { lesson: lesson.confidence },
    });
    expect(evaluation.outcome.status).toBe(covered ? "evaluated" : "abstained");
    if (covered) {
      expect(run.steps.filter((step) => step.kind === "model_attempt")).toEqual([]);
      expect(evaluation.outcome).toMatchObject({ proposal: { kind: "stay" } });
      expect(
        run.steps
          .filter((step) => step.kind === "policy_shadow")
          .map((step) => [step.status, step.outcomeCode]),
      ).toEqual([["succeeded", "agreeing"]]);
    } else {
      expect(evaluation.outcome).toMatchObject({ reason: "novel" });
      expect(
        run.steps.filter((step) => step.kind === "model_attempt").map((step) => step.status),
      ).toEqual(["succeeded"]);
    }
    evaluations.push({ evaluation, run });
  }
  await activation("configure", {
    configuration: { ...configuration, enabled: false },
    policy: { allowModel: true, modelBudget: 20 },
  });
  return { sources, bindingId, jobId, evaluations, preview, counterfactual: comparison.body };
}
