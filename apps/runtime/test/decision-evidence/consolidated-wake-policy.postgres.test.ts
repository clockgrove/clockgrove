import {
  encodeCanonicalNode,
  openConsolidation,
  replayConsolidation,
  runConsolidation,
} from "@clockgrove/application";
import {
  consolidationSlot,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_CONSOLIDATION_POLICY,
  scoreUtility,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { consolidationStoreFor, startDueConsolidation } from "../../src/consolidation.js";
import {
  ACTOR,
  configurePolicyWake,
  governedWakeSkill,
  runTriageFixture,
  staySkillTemplate,
  triageAnswer,
} from "../policy-wake-fixture.js";
import { advanceCommand } from "../world-fixture.js";
import { isNativeWorldOwnerChild, withNativeWorldOwner } from "../world-owner/native-harness.js";

import { recordWave6Observation } from "../world-owner/wave6-evidence.js";

const file = "apps/runtime/test/decision-evidence/consolidated-wake-policy.postgres.test.ts";
const fullName = "consolidates twenty real wake choices into a governed policy in the actor job";
it(fullName, async () => {
  if (!isNativeWorldOwnerChild()) {
    await runTriageFixture(
      file,
      Array.from({ length: 21 }, () => triageAnswer("compiled_routine")),
    );
    return;
  }
  await withNativeWorldOwner(
    async (owner) => {
      const { wake, post, configuration } = await configurePolicyWake(owner);
      await post("configure", { configuration, policy: { allowModel: true, modelBudget: 21 } });
      const { state } = owner.world.birth;
      const actor = state.entities.find((entity) => entity.objectId === ACTOR)!;
      const { trace } = scoreUtility(
        state,
        actor,
        state.simulationTime,
        owner.world.behavior.policy,
        "distillation-fixture",
      );
      const perceived = trace.candidates.flatMap(({ action, features }) =>
        "targetObjectId" in action && features.perceived === 10000n ? [action.targetObjectId] : [],
      );
      const targetObjectId = perceived.find((id) => id === "fixture.snack-dish") ?? perceived[0];
      if (!targetObjectId) throw new Error("fixture has no perceived target");
      const skill = (await staySkillTemplate())(["0", "1", "2", "3"], targetObjectId);
      await governedWakeSkill(owner, ACTOR).create("skills/train/SKILL.md", skill, "source");
      const scope = { ...owner.scope, actorId: ACTOR };
      const simulationTime = Number(owner.world.birth.state.simulationTime);
      const policy = DEFAULT_CONSOLIDATION_POLICY;
      await wake("train-0", "Inspect the declared situation");
      expect(
        await owner.sql(
          "SELECT payload->'inputSnapshot'->'declaredRoutine'->'inputManifest'->'values'->>'nearby' FROM clockgrove.events WHERE event_type='WakeTriageRecorded'",
        ),
      ).toBe("true");
      for (let i = 1; i < 20; i++) await wake(`train-${i}`, "Inspect the declared situation");
      const jobId = await owner.withSqlClient(async (client) => {
        const store = consolidationStoreFor(client, "local");
        const ports = { store, policy, beliefPolicy: DEFAULT_BELIEF_POLICY, decider: undefined };
        expect(
          await store.due(
            scope,
            [ACTOR],
            consolidationSlot(simulationTime, policy),
            simulationTime,
            1,
          ),
        ).toEqual([{ actorId: ACTOR, runningId: null }]);
        const slot = consolidationSlot(simulationTime, policy);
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
          (operation) => operation(client),
          {
            scope,
            simulationTime: state.simulationTime,
            document: encodeCanonicalNode({ state }),
          },
          [ACTOR],
          new AbortController().signal,
        );
        expect(dispatched).toHaveLength(1);
        const id = dispatched[0]!;
        expect(await openConsolidation(ports, { scope, simulationTime })).toMatchObject({
          status: "existing",
          job: { consolidationId: id },
        });
        const sourceCount = () =>
          owner.sql("SELECT count(*) FROM clockgrove.actor_policy_bindings");
        expect(await sourceCount()).toBe("0");
        expect((await runConsolidation(ports, scope, id)).state).toBe("committed");
        expect((await runConsolidation(ports, scope, id)).state).toBe("committed");
        expect(await sourceCount()).toBe("1");
        expect(await store.due(scope, [ACTOR], slot + 1, simulationTime, 1)).toEqual([]);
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
        const job = await store.read(scope, id);
        expect(job?.manifest?.wakeSelectionHash).toMatch(/^[a-f0-9]{64}$/);
        if (!job) throw new Error("committed consolidation job disappeared");
        const committed = await store.committedEvents(job);
        const replay = (hash?: string) =>
          replayConsolidation(job, new Map(), ports.beliefPolicy, committed, hash).matches;
        expect(replay()).toBe(false);
        expect(replay(await store.verifiedWakeSelectionHash(job))).toBe(true);
        expect(
          await store.verifiedWakeSelectionHash({ ...job, simulationTime: job.simulationTime + 1 }),
        ).toBeUndefined();
        const adopted = JSON.parse(
          await owner.sql(`SELECT to_jsonb(v.content) FROM clockgrove.actor_policy_bindings b
        JOIN clockgrove.actor_document_versions v ON (v.tenant_id,v.document_id,v.version)=(b.tenant_id,b.source_document_id,b.source_version)
        WHERE b.actor_id='${ACTOR}' AND b.principal_id='system:world:${scope.worldId}'`),
        );
        const ids = JSON.parse(
          await owner.sql(
            `SELECT jsonb_agg(event_id) FROM clockgrove.events WHERE event_type='WakeTriageRecorded' AND payload->>'objectId'='${ACTOR}'`,
          ),
        ) as string[];
        expect(ids).toHaveLength(20);
        for (const eventId of ids) expect(adopted).toContain(`decision-choice:${eventId}`);
        return id;
      });
      const modelCalls = async () =>
        Number(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt' AND status='succeeded'",
          ),
        );
      const beforeMatch = await modelCalls();
      await wake("distilled", "Inspect the declared situation");
      const afterMatch = await modelCalls();
      expect(afterMatch).toBe(20);
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND outcome_code='evaluated'",
        ),
      ).toBe("1");
      const revision = BigInt(
        await owner.sql("SELECT revision FROM clockgrove.partition_states LIMIT 1"),
      );
      const retired = await owner.submit({
        ...advanceCommand(
          owner.world,
          "remove-perceived-target",
          owner.world.birth.state.simulationTime,
          revision,
        ),
        type: "object.retire",
        payload: { schemaVersion: 1, objectId: targetObjectId, disposition: "discard" },
      });
      expect(retired.status, JSON.stringify(retired.body)).toBe(200);
      await wake("novel", "Inspect the declared situation");
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND outcome_code='novel'",
        ),
      ).toBe("1");
      const afterNovel = await modelCalls();
      expect(afterNovel).toBe(21);
      const evidence = JSON.parse(
        await owner.sql(`SELECT jsonb_build_object('bindingId',b.binding_id,'sourceHash',v.source_hash,
       'observedChoices',(SELECT count(*) FROM clockgrove.events WHERE event_type='WakeTriageRecorded' AND payload->>'objectId'='${ACTOR}'
       AND payload->'inputSnapshot'->'declaredRoutine' IS NOT NULL))
       FROM clockgrove.actor_policy_bindings b JOIN clockgrove.actor_document_versions v
       ON (v.tenant_id,v.document_id,v.version)=(b.tenant_id,b.source_document_id,b.source_version)
       WHERE b.actor_id='${ACTOR}' AND b.principal_id='system:world:${scope.worldId}'`),
      );
      expect(evidence.observedChoices).toBe(20);
      await recordWave6Observation("policyOutcome", {
        file,
        fullName,
        evidence: {
          ...evidence,
          matchModelCalls: afterMatch - beforeMatch,
          novelModelCalls: afterNovel - afterMatch,
        },
      });
      const archived = await owner.request("/v1/runtime/actor-documents/change", {
        version: 1,
        ...owner.scope,
        actorId: ACTOR,
        changeSetId: "archive-original-after-votes",
        operations: [{ op: "archive", path: "skills/train/SKILL.md", expectedVersion: 1 }],
      });
      expect(archived.status).toBe(200);
      await owner.withSqlClient(async (client) => {
        const store = consolidationStoreFor(client, "local");
        const retained = await store.read(scope, jobId);
        if (!retained) throw new Error("expected committed job");
        expect(
          await openConsolidation(
            { store, policy, beliefPolicy: DEFAULT_BELIEF_POLICY, decider: undefined },
            { scope, simulationTime },
          ),
        ).toEqual({ status: "existing", job: retained });
        expect(await store.verifiedWakeSelectionHash(retained)).toBe(
          retained.manifest!.wakeSelectionHash,
        );
      });
    },
    { modelRoutes: true },
  );
}, 120000);
