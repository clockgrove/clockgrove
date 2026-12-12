import {
  type CanonicalNode,
  decodeCanonicalNode,
  type ForkResult,
  openConsolidation,
  replayConsolidation,
  runConsolidation,
} from "@clockgrove/application";
import { type BoundPolicyEvaluation, decodeRunWalk } from "@clockgrove/contracts";
import { consolidationSlot } from "@clockgrove/kernel";
import { PostgreSqlConsolidationStore } from "@clockgrove/persistence";
import { expect } from "vitest";
import {
  startDueConsolidation,
  withConsolidationPorts,
} from "../../../apps/runtime/src/consolidation.js";
import {
  configurePolicyWake,
  triageAnswer,
} from "../../../apps/runtime/test/policy-wake-fixture.js";
import {
  advanceCommand,
  northStarMinimumChoices,
} from "../../../apps/runtime/test/world-fixture.js";
import type { NativeWorldOwner } from "../../../apps/runtime/test/world-owner/native-harness.js";
import { NativeDriver } from "../../../apps/runtime/test/world-owner/native-parity.js";
import { northStarPreview } from "../../../apps/runtime/test/world-owner/north-star-preview.js";
import { recordWave6Observation } from "../../../apps/runtime/test/world-owner/wave6-evidence.js";

export async function northStarPolicy(
  owner: NativeWorldOwner,
  sources: { beliefId: string; commandId: string; draftIndex: number },
  prepared?: (cut: ForkResult) => void,
) {
  const actorId = "fixture.keeper";
  const json = async (query: string) => JSON.parse(await owner.sql(query));
  const partition = () =>
    json(
      `SELECT json_build_object('time',simulation_time::text,'revision',revision::text,'document',document)::text FROM clockgrove.partition_states WHERE timeline_id='${owner.scope.timelineId}'`,
    ) as Promise<{ time: string; revision: string; document: CanonicalNode }>;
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
  const lesson = await json(
    `SELECT json_build_object('revision',revision,'confidence',confidence)::text FROM clockgrove.actor_beliefs WHERE actor_id='fixture.keeper' AND belief_id='${sources.beliefId}'`,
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
  const length = northStarMinimumChoices + 1;
  const modelBudget = await json(
    `SELECT model_calls_reserved + ${length} FROM clockgrove.actor_activation_policies WHERE world_id='${owner.scope.worldId}' AND timeline_id='${owner.scope.timelineId}' AND actor_id='${actorId}'`,
  );
  const configure = (enabled: boolean) =>
    activation("configure", {
      configuration: { ...configuration, enabled },
      policy: { allowModel: true, modelBudget },
    });
  await configure(true);
  process.env.WAKE_TRIAGE_CONFIG = JSON.stringify({ dailyBudgetMicrousd: 100000 });
  process.env.NATIVE_WAKE_TRIAGE_SCRIPT = JSON.stringify(
    Array.from({ length }, () => triageAnswer("compiled_routine")),
  );
  try {
    await owner.replace({ consolidation: "scripted" });
  } finally {
    delete process.env.WAKE_TRIAGE_CONFIG;
    delete process.env.NATIVE_WAKE_TRIAGE_SCRIPT;
  }
  const modelCalls = (): Promise<number> =>
    json(
      `SELECT count(*) FROM clockgrove.run_steps s JOIN clockgrove.agent_runs r USING (tenant_id,run_id)
        JOIN clockgrove.actor_activations a ON a.tenant_id=r.tenant_id AND r.input_message_id='activation:'||a.activation_id
        WHERE r.world_id='${owner.scope.worldId}' AND r.timeline_id='${owner.scope.timelineId}' AND r.actor_id='${actorId}'
        AND (a.causal_root LIKE 'north-star-train-%' OR a.causal_root IN ('north-star-covered','north-star-novel'))
        AND s.kind='model_attempt' AND s.status='succeeded'`,
    );
  for (let index = 0; index < northStarMinimumChoices; index++)
    await wake(`north-star-train-${index}`);
  expect(
    await owner.sql(`SELECT bool_and((payload->'inputSnapshot'->'declaredRoutine'->'inputManifest'->'values'->>'nearby')::boolean)
    FROM clockgrove.events WHERE event_type='WakeTriageRecorded' AND payload->>'objectId'='${actorId}'`),
  ).toBe("t");
  const scope = { ...owner.scope, actorId };
  const current = await partition();
  const simulationTime = Number(current.time);
  return withConsolidationPorts(
    { PROVIDER_ENVIRONMENT: "local" },
    owner.withSqlClient,
    scope,
    undefined,
    async (ports) => {
      const { store, policy } = ports;
      if (!(store instanceof PostgreSqlConsolidationStore))
        throw new Error("expected native store");
      const slot = consolidationSlot(simulationTime, policy);
      const dueActor = [{ actorId, runningId: null }];
      expect(await store.due(scope, [actorId], slot, simulationTime, 1)).toEqual(dueActor);
      const wakeSelection = await store.wakeSelection(
        scope,
        "concurrent-next-slot",
        simulationTime,
        policy,
      );
      if (!wakeSelection) throw new Error("missing trained choice window");
      const dispatched: string[] = [];
      await startDueConsolidation(
        {
          PROVIDER_ENVIRONMENT: "local",
          CONSOLIDATION_WORKFLOW: {
            async createBatch(instances) {
              dispatched.push(...instances.map(({ params }) => params.consolidationId));
              return instances;
            },
            async get() {
              throw new Error("unexpected recovery for a fresh job");
            },
          },
        },
        owner.withSqlClient,
        {
          scope,
          simulationTime: BigInt(simulationTime),
          document: current.document,
        },
        [actorId],
        new AbortController().signal,
      );
      expect(dispatched).toHaveLength(1);
      const jobId = dispatched[0]!;
      expect(await openConsolidation(ports, { scope, simulationTime })).toMatchObject({
        status: "existing",
        job: { consolidationId: jobId },
      });
      const sourceCount = () => owner.sql("SELECT count(*) FROM clockgrove.actor_policy_bindings");
      expect(await sourceCount()).toBe("0");
      expect((await runConsolidation(ports, scope, jobId)).state).toBe("committed");
      expect((await runConsolidation(ports, scope, jobId)).state).toBe("committed");
      expect(await sourceCount()).toBe("1");
      // Earlier episodes remain due; the committed wake window itself cannot open again.
      expect(await store.due(scope, [actorId], slot + 1, simulationTime, 1)).toEqual(dueActor);
      expect(
        await store.wakeSelection(scope, "concurrent-next-slot", simulationTime, policy),
      ).toBeUndefined();
      expect(
        await store.open({
          scope,
          consolidationId: "concurrent-next-slot",
          slot: slot + 1,
          simulationTime,
          policyVersion: policy.policyVersion,
          reserveMicrousd: policy.jobCeilingMicrousd,
          dailyBudgetMicrousd: policy.dailyBudgetMicrousd,
          wakeOnly: true,
          wakeSelection,
        }),
      ).toEqual({ status: "not-due" });
      const job = await store.read(scope, jobId);
      expect(job?.manifest?.wakeSelectionHash).toMatch(/^[a-f0-9]{64}$/u);
      if (!job?.manifest) throw new Error("committed consolidation job disappeared");
      const committed = await store.committedEvents(job);
      const stored = await store.payloads(job, [
        ...job.manifest.items.map((item) => item.eventId),
        ...(job.manifest.publicSources?.map((item) => item.eventId) ?? []),
        ...(job.manifest.maintenance?.sources.map((item) => item.eventId) ?? []),
      ]);
      const replay = (hash?: string) =>
        replayConsolidation(job, stored, ports.beliefPolicy, committed, hash).matches;
      expect(replay()).toBe(false);
      expect(replay(await store.verifiedWakeSelectionHash(job))).toBe(true);
      expect(
        await store.verifiedWakeSelectionHash({ ...job, simulationTime: job.simulationTime + 1 }),
      ).toBeUndefined();
      const bindingId = `distilled:${jobId}`;
      const preview = await northStarPreview(owner, "outsider-session-token", prepared);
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
      const modelCounts: number[] = [];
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
        modelCounts.push(await modelCalls());
        const expectedCalls = covered ? 20 : 21;
        const diagnostic =
          modelCounts.at(-1) === expectedCalls
            ? undefined
            : await owner.sql(
                `SELECT jsonb_agg(jsonb_build_object('root',a.causal_root,'activationStatus',a.status,'runId',r.run_id,'runStatus',r.status,
          'steps',(SELECT jsonb_agg(jsonb_build_object('kind',s.kind,'status',s.status,'outcome',s.outcome_code)) FROM clockgrove.run_steps s WHERE s.tenant_id=r.tenant_id AND s.run_id=r.run_id)))
          FROM clockgrove.actor_activations a LEFT JOIN clockgrove.agent_runs r ON r.tenant_id=a.tenant_id AND r.input_message_id='activation:'||a.activation_id
          WHERE a.world_id='${owner.scope.worldId}' AND a.timeline_id='${owner.scope.timelineId}' AND a.actor_id='${actorId}' AND a.causal_root LIKE 'north-star-train-%'`,
              );
        expect(modelCounts.at(-1), diagnostic).toBe(expectedCalls);
        const runId = await owner.sql(
          `SELECT run_id FROM clockgrove.agent_runs WHERE input_message_id=(SELECT 'activation:' || activation_id FROM clockgrove.actor_activations WHERE causal_root='${root}')`,
        );
        const inspected = await post("/v1/runtime/runs/inspect", { runId });
        expect(inspected.status, JSON.stringify(inspected.body)).toBe(200);
        const run = decodeRunWalk(inspected.body).runs.find((run) => run.runId === runId)!;
        expect(run.steps.filter((step) => step.kind === "policy_evaluation")).toHaveLength(1);
        const modelSteps = run.steps.filter((step) => step.kind === "model_attempt");
        const step = run.steps.find((step) => step.kind === "policy_evaluation")!;
        const evaluation = decodeCanonicalNode(
          JSON.parse(step.input!.text!)[1],
        ) as BoundPolicyEvaluation;
        expect(evaluation.binding.bindingId).toBe(bindingId);
        expect(evaluation.inputManifest).toEqual({
          schemaVersion: 1,
          values: covered
            ? { lesson: lesson.confidence, nearby: true }
            : { lesson: lesson.confidence },
        });
        expect(evaluation.outcome.status).toBe(covered ? "evaluated" : "abstained");
        if (covered) {
          expect(modelSteps).toEqual([]);
          expect(evaluation.outcome).toMatchObject({ proposal: { kind: "stay" } });
          expect(
            run.steps
              .filter((step) => step.kind === "policy_shadow")
              .map((step) => [step.status, step.outcomeCode]),
          ).toEqual([["succeeded", "agreeing"]]);
        } else {
          expect(evaluation.outcome).toMatchObject({ reason: "novel" });
          expect(modelSteps.map((step) => step.status)).toEqual(["succeeded"]);
        }
        evaluations.push({ evaluation, run });
      }
      const evidence =
        await json(`SELECT jsonb_build_object('bindingId',b.binding_id,'sourceHash',v.source_hash,
        'content',v.content,'ids',(SELECT jsonb_agg(event_id) FROM clockgrove.events WHERE event_type='WakeTriageRecorded' AND payload->>'objectId'='${actorId}' AND payload->'inputSnapshot'->'declaredRoutine' IS NOT NULL),
        'observedChoices',(SELECT count(*) FROM clockgrove.events WHERE event_type='WakeTriageRecorded' AND payload->>'objectId'='${actorId}'
        AND payload->'inputSnapshot'->'declaredRoutine' IS NOT NULL)) FROM clockgrove.actor_policy_bindings b
        JOIN clockgrove.actor_document_versions v ON (v.tenant_id,v.document_id,v.version)=(b.tenant_id,b.source_document_id,b.source_version)
        WHERE b.actor_id='${actorId}' AND b.principal_id='system:world:${scope.worldId}'`);
      const ids = evidence.ids as string[];
      expect(ids).toHaveLength(20);
      for (const eventId of ids) expect(evidence.content).toContain(`decision-choice:${eventId}`);
      expect(evidence.observedChoices).toBe(20);
      await recordWave6Observation("policyOutcome", {
        file: "apps/runtime/test/north-star-learning.journey.postgres.test.ts",
        fullName:
          "retains teaching testimony, revised skill and native consolidation from one captured storm",
        evidence: {
          ...evidence,
          matchModelCalls: modelCounts[0]! - northStarMinimumChoices,
          novelModelCalls: modelCounts[1]! - modelCounts[0]!,
        },
      });
      const archived = await post("/v1/runtime/actor-documents/change", {
        actorId,
        changeSetId: "archive-original-after-votes",
        operations: [{ op: "archive", path: "skills/rain-shelter/SKILL.md", expectedVersion: 3 }],
      });
      expect(archived.status).toBe(200);
      const retained = await store.read(scope, jobId);
      if (!retained) throw new Error("expected committed job");
      expect(await openConsolidation(ports, { scope, simulationTime })).toEqual({
        status: "existing",
        job: retained,
      });
      expect(await store.verifiedWakeSelectionHash(retained)).toBe(
        retained.manifest!.wakeSelectionHash,
      );
      await configure(false);
      await owner.replace({ consolidation: true });
      return { sources, bindingId, jobId, evaluations, preview, counterfactual: comparison.body };
    },
  );
}
