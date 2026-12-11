import { decodeCanonicalNode, openConsolidation, runConsolidation } from "@clockgrove/application";
import { type BoundPolicyEvaluation, decodeRunWalk } from "@clockgrove/contracts";
import { DEFAULT_BELIEF_POLICY, DEFAULT_CONSOLIDATION_POLICY } from "@clockgrove/kernel";
import { expect } from "vitest";
import { consolidationStoreFor } from "../../../apps/runtime/src/consolidation.js";
import { configurePolicyWake } from "../../../apps/runtime/test/policy-wake-fixture.js";
import { advanceCommand } from "../../../apps/runtime/test/world-fixture.js";
import { writeFixtureGuide } from "../../../apps/runtime/test/world-owner/field-guide-writer.js";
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
  const driver = new NativeDriver(owner, Promise.resolve(), true);
  const advance = async (id: string, time: bigint) => {
    const response = await owner.submit(advanceCommand(owner.world, id, time, null));
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    await driver.settle();
  };
  const visit = async (x: bigint, id: string, replan = false) => {
    const current = await partition();
    const time = BigInt(current.time);
    const moved = await owner.submit({
      ...advanceCommand(owner.world, id, time, BigInt(current.revision)),
      type: replan ? "movement.replan" : "movement.start",
      payload: {
        schemaVersion: 1,
        objectId: actorId,
        ...(replan ? { at: time } : {}),
        destination: {
          kind: "pose",
          pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [x, 8000n] },
        },
        unitsPerSecond: 1000n,
      },
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    await advance(`${id}-arrival`, time + 12001n);
  };
  await visit(12000n, "north-star-leave-cover", true);
  expect(
    await owner.sql(
      "SELECT to_node FROM clockgrove.graph_edges WHERE from_node='fixture.keeper' AND edge_type='located-in' AND valid_to IS NULL",
    ),
  ).toBe(owner.scope.spaceId);
  const post = (path: string, fields: object) =>
    owner.request(path, { version: 1, ...owner.scope, ...fields }, "outsider-session-token");
  const wakes = await configurePolicyWake(owner, undefined, actorId, "outsider-session-token");
  const { configuration, post: activation, wake } = wakes;
  const lesson = JSON.parse(
    await owner.sql(
      `SELECT json_build_object('revision',revision,'confidence',confidence,'status',status)::text FROM clockgrove.actor_beliefs WHERE actor_id='fixture.keeper' AND belief_id='${sources.beliefId}'`,
    ),
  );
  const revision = lesson.revision as number;
  const band = String(Math.min(3, Math.floor(lesson.confidence / 2500)));
  const table = {
    schemaVersion: 1,
    inputs: [
      {
        kind: "belief-confidence",
        name: "lesson",
        beliefRef: `learned:${sources.beliefId}@${revision}`,
        bands: [band],
      },
      {
        kind: "perceived",
        name: "nearby",
        targetObjectId: "fixture.cedar-hollow",
        bands: ["yes", "no"],
      },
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
  const enabled = await fetch(new URL("/actor-agent", await owner.origin()), {
    method: "POST",
    headers: { authorization: `Bearer ${await owner.token()}`, "content-type": "application/json" },
    body: JSON.stringify({ scope: owner.scope, actorId, op: "enable-captured-policy" }),
  });
  expect(enabled.status).toBe(200);
  await owner.replace();
  await activation("configure", { configuration, policy: { allowModel: true, modelBudget: 32 } });
  for (let index = 0; index < DEFAULT_CONSOLIDATION_POLICY.distillationMinimumChoices; index++)
    await wake(`north-star-train-${index}`);
  const scope = { ...owner.scope, actorId };
  const jobId = await owner.withSqlClient(async (client) => {
    const ports = {
      store: consolidationStoreFor(client, "local"),
      policy: DEFAULT_CONSOLIDATION_POLICY,
      beliefPolicy: DEFAULT_BELIEF_POLICY,
      decider: undefined,
    };
    const simulationTime = Number((await partition()).time);
    const opened = await openConsolidation(ports, { scope, simulationTime });
    expect(opened.status, JSON.stringify(opened)).toBe("opened");
    if (opened.status !== "opened") throw new Error(opened.status);
    expect((await runConsolidation(ports, scope, opened.job.consolidationId)).state).toBe(
      "committed",
    );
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
    if (root === "north-star-novel") {
      const current = await partition();
      const retired = await owner.submit({
        ...advanceCommand(
          owner.world,
          "north-star-remove-cedar",
          BigInt(current.time),
          BigInt(current.revision),
        ),
        type: "object.retire",
        payload: { schemaVersion: 1, objectId: "fixture.cedar-hollow", disposition: "discard" },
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
      values:
        root === "north-star-covered"
          ? { lesson: lesson.confidence, nearby: true }
          : { lesson: lesson.confidence },
    });
    expect(evaluation.outcome.status).toBe(
      root === "north-star-covered" ? "evaluated" : "abstained",
    );
    if (root === "north-star-covered") {
      expect(evaluation.outcome).toMatchObject({
        proposal: { kind: "stay" },
      });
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
    policy: { allowModel: true, modelBudget: 32 },
  });
  const guides = [];
  for (let index = 0; index < 2; index++) {
    const witness = JSON.parse(
      await owner.sql(
        `SELECT json_build_object('beliefEventId',event_id,'beliefId',payload->>'beliefId','beliefRevision',(payload->>'revision')::int,'confidence',(payload->>'confidence')::int)::text FROM clockgrove.cognitive_events WHERE actor_id='fixture.keeper' AND event_type='BeliefRevised' AND payload->>'beliefId'='${sources.beliefId}' ORDER BY (payload->>'revision')::int DESC LIMIT 1`,
      ),
    );
    expect(witness.beliefId).toBe(sources.beliefId);
    await writeFixtureGuide(
      owner,
      actorId,
      {
        guide: {
          title: "Rain shelter",
          audience: { kind: "actor", actorId },
          changes: {
            what: `Shelter edition ${index + 1}`,
            why: "Compare retained shelter testimony with the policy validity boundary",
          },
        },
        sentences: [
          {
            text:
              index === 0
                ? "Compare perceived shelters in rain."
                : "Check novelty before following shelter advice.",
            cites: [witness.beliefEventId],
            confidence: witness.confidence,
            limits: "Testimony; verify against firsthand perception.",
          },
        ],
      },
      DEFAULT_CONSOLIDATION_POLICY.cadenceMs * (index + 2),
    );
    const guide = JSON.parse(
      await owner.sql(
        "SELECT row_to_json(v)::text FROM clockgrove.actor_document_versions v JOIN clockgrove.actor_documents d USING(tenant_id,document_id) WHERE d.actor_id='fixture.keeper' AND d.kind='field-guide' ORDER BY version DESC LIMIT 1",
      ),
    );
    expect(guide.version).toBe(index + 1);
    expect(guide.content).toContain(`[event:${witness.beliefEventId}]`);
    guides.push({ ...guide, ...witness });
  }
  expect(guides[1].document_id).toBe(guides[0].document_id);
  expect(guides[1].beliefRevision).toBeGreaterThan(guides[0].beliefRevision);
  const counterfactual = comparison.body;
  return { sources, bindingId, jobId, evaluations, guides, preview, counterfactual };
}
