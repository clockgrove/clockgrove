import { openConsolidation, replayConsolidation, runConsolidation } from "@clockgrove/application";
import {
  consolidationSlot,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_CONSOLIDATION_POLICY,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { consolidationStoreFor } from "../../src/consolidation.js";
import {
  ACTOR,
  configurePolicyWake,
  governedWakeSkill,
  runTriageFixture,
  staySkillTemplate,
  triageAnswer,
} from "../policy-wake-fixture.js";
import { isNativeWorldOwnerChild, withNativeWorldOwner } from "../world-owner/native-harness.js";

const file = "apps/runtime/test/decision-evidence/consolidated-wake-policy.postgres.test.ts";
it("consolidates twenty real wake choices into a governed policy in the actor job", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runTriageFixture(
      file,
      Array.from({ length: 20 }, () => triageAnswer("compiled_routine")),
    );
    return;
  }
  await withNativeWorldOwner(
    async (owner) => {
      const { wake } = await configurePolicyWake(owner);
      const skill = (await staySkillTemplate())(["0", "1", "2", "3"]);
      await governedWakeSkill(owner, ACTOR).create("skills/train/SKILL.md", skill, "source");
      const scope = { ...owner.scope, actorId: ACTOR };
      const simulationTime = Number(owner.world.birth.state.simulationTime);
      const policy = DEFAULT_CONSOLIDATION_POLICY;
      for (let i = 0; i < 20; i++) await wake(`train-${i}`, "Inspect the declared situation");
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
        const opened = await openConsolidation(ports, { scope, simulationTime });
        if (opened.status !== "opened")
          throw new Error(`expected new choice job, received ${opened.status}`);
        const id = opened.job.consolidationId;
        const sourceCount = () =>
          owner.sql("SELECT count(*) FROM clockgrove.actor_policy_bindings");
        expect(await sourceCount()).toBe("0");
        expect((await runConsolidation(ports, scope, id)).state).toBe("committed");
        expect((await runConsolidation(ports, scope, id)).state).toBe("committed");
        expect(await sourceCount()).toBe("1");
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
      await wake("distilled", "Inspect the declared situation");
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt' AND status='succeeded'",
        ),
      ).toBe("20");
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND outcome_code='evaluated'",
        ),
      ).toBe("1");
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
        expect(await store.verifiedWakeSelectionHash(retained)).toBe(
          retained.manifest!.wakeSelectionHash,
        );
      });
    },
    { modelRoutes: true },
  );
}, 120000);
