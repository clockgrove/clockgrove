// test-tier: 2
// test-seconds: 26
// test-claim: Scoped recorded choices support a governed policy that skips a model on a matching
//   wake and returns a changed feature to cognition.
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { openConsolidation } from "@clockgrove/application";
import {
  type DistillationDecisionChoice,
  decodeBrowserScope,
  decodeOpaqueId,
  POLICY_FLAG_BANDS,
  POLICY_QUARTER_BANDS,
} from "@clockgrove/contracts";
import {
  consolidationSlot,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_CONSOLIDATION_POLICY,
  distillDecisionChoices,
  freezeCompiledPolicyInputs,
  scoreUtility,
} from "@clockgrove/kernel";
import { PostgreSqlConsolidationStore, withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  ACTOR,
  configurePolicyWake,
  governedWakeSkill,
  runTriageFixture,
  triageAnswer,
} from "./policy-wake-fixture.js";
import { advanceCommand, stateHash } from "./world-fixture.js";
import { isNativeWorldOwnerChild, withNativeWorldOwner } from "./world-owner/native-harness.js";

const file = "apps/runtime/test/decision-distillation.postgres.test.ts";
// The full default cohort runs through the world job in the north-star learning journey.
const compatibilityPolicy = {
  ...DEFAULT_CONSOLIDATION_POLICY,
  distillationMinimumChoices: 2,
  distillationWindow: 2,
};
it("adopts recorded actor choices, uses the matching policy and returns a novel wake to cognition", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runTriageFixture(
      file,
      Array.from({ length: 3 }, () => triageAnswer("compiled_routine")),
    );
    return;
  }
  await withNativeWorldOwner(
    async (owner) => {
      const { wake, routine } = await configurePolicyWake(owner);
      const { tenantId, worldId, timelineId } = decodeBrowserScope(owner.scope);
      const actorId = decodeOpaqueId(ACTOR, "ObjectId");
      const bindingScope = { tenantId, worldId, timelineId, actorId };
      const result = await owner.withSqlClient(async (client) => {
        const { state } = owner.world.birth;
        const birthHash = await stateHash(state);
        const storedHash = () =>
          owner.sql("SELECT state_hash FROM clockgrove.partition_states LIMIT 1");
        expect(await storedHash()).toBe(birthHash);
        const actor = state.entities.find((entity) => entity.objectId === actorId)!;
        const { trace } = scoreUtility(
          state,
          actor,
          state.simulationTime,
          owner.world.behavior.policy,
          "distillation-fixture",
        );
        const targets = trace.candidates.flatMap(({ action, features }) =>
          "targetObjectId" in action && features.perceived === 10000n
            ? [action.targetObjectId]
            : [],
        );
        const targetObjectId = targets.find((id) => id === "fixture.snack-dish") ?? targets[0];
        if (!targetObjectId) throw new Error("fixture has no perceived target");
        const inputs: DistillationDecisionChoice["inputs"] = [
          {
            kind: "need",
            name: "appetite",
            feature: "hunger",
            bands: POLICY_QUARTER_BANDS,
          },
          {
            kind: "perceived",
            name: "nearby",
            targetObjectId,
            bands: POLICY_FLAG_BANDS,
          },
        ];
        const inputManifest = freezeCompiledPolicyInputs({
          appetite: Number(trace.candidates[0]!.features.hunger),
          nearby: true,
        });
        const declaration = {
          inputs,
          inputManifest,
          proposal: { kind: "stay" as const },
          requiredCapabilities: ["perception.list"],
        };
        const otherActor = decodeOpaqueId("fixture.keeper", "ObjectId");
        const training = async (
          id: string,
          count: number,
          configure: typeof routine,
          heartbeat: typeof wake,
        ) => {
          await configure(
            "quiet",
            "noop",
            JSON.stringify(declaration.proposal),
            JSON.stringify(inputManifest.values),
          );
          await configure(
            "train",
            "escalate",
            "Consider this wake",
            "The declared situation applies",
          );
          for (let i = 0; i < count; i++)
            await heartbeat(`vote-${id}-${i}`, "same declared situation", "train");
        };
        await training(actorId, 2, routine, wake);
        const foreign = await configurePolicyWake(owner, "Consider this wake", otherActor);
        await training(otherActor, 1, foreign.routine, foreign.wake);
        expect(await storedHash()).toBe(birthHash);
        const events = await client.query(
          "SELECT event_id,journal_position,payload FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND event_type='WakeTriageRecorded' ORDER BY transaction_id DESC, journal_position DESC",
          [tenantId, worldId, timelineId],
        );
        const votes = events.rows as {
          event_id: string;
          journal_position: string;
          payload: Pick<DistillationDecisionChoice, "status" | "choice"> & { objectId: string };
        }[];
        const foreignId = votes.find((vote) => vote.payload.objectId === otherActor)?.event_id;
        if (foreignId === undefined)
          throw new Error("Expected the second actor's recorded decision");
        const choices: DistillationDecisionChoice[] = votes
          .filter((vote) => vote.payload.objectId === actorId)
          .map((row) => ({
            ...declaration,
            scope: bindingScope,
            eventId: row.event_id,
            actorSequence: Number(row.journal_position),
            status: row.payload.status,
            choice: row.payload.choice,
          }));
        expect(choices).toHaveLength(2);
        const retained = await withClientTransaction(
          client,
          {
            authorization: {
              tenantId,
              principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
              privacyCeiling: { version: 1, allowedCategories: ["private_cognition"] },
            },
          },
          async () => {
            const read = (actor: string, limit: number, ids: readonly string[] | null = null) =>
              client.query(
                "SELECT * FROM clockgrove.consolidation_wake_window($1,$2,$3,$4,$5,$6)",
                [worldId, timelineId, actor, state.simulationTime.toString(), limit, ids],
              );
            expect((await read(actorId, 2, [foreignId])).rows).toEqual([]);
            expect((await read(otherActor, 2)).rows).toHaveLength(1);
            return (await read(actorId, 2)).rows;
          },
        );
        expect(retained).toEqual(
          choices.slice(0, 2).map((vote) => ({
            event_id: vote.eventId,
            payload_hash: expect.any(String),
            choice_status: "picked",
            choice: "compiled_routine",
            declared_routine: null,
            session_id: expect.any(String),
            principal_id: expect.any(String),
          })),
        );
        const store = new PostgreSqlConsolidationStore(client);
        const policy = compatibilityPolicy;
        const simulationTime = Number(state.simulationTime);
        const request = { scope: { ...owner.scope, actorId }, simulationTime };
        const ports = { store, policy, beliefPolicy: DEFAULT_BELIEF_POLICY, decider: undefined };
        const slot = consolidationSlot(simulationTime, policy);
        expect(
          await store.openDue(
            request.scope,
            [actorId],
            slot,
            simulationTime,
            1,
            policy,
            new AbortController().signal,
          ),
        ).toEqual([]);
        expect(await openConsolidation(ports, request)).toEqual({ status: "not-due" });
        const proposal = distillDecisionChoices({
          hasOlderChoices: false,
          scope: bindingScope,
          consolidationId: "consolidation-fixture",
          choices,
          policy,
          grantedCapabilities: ["perception.list"],
        });
        if (proposal.status !== "proposed") throw new Error(proposal.reason);
        return { proposal, now: state.simulationTime, targetObjectId, foreignId };
      });
      const { create: write, adopt } = governedWakeSkill(owner, actorId);
      const { proposal } = result;
      for (const [name, citation] of [
        ["missing", "unrecorded-vote"],
        ["foreign", result.foreignId],
      ] as const) {
        const invalid = await write(
          `skills/${name}/SKILL.md`,
          proposal.content.replace(proposal.choiceEventIds[0]!, citation),
          `${name}-choice`,
        );
        expect(await adopt(invalid, `${name}-choice-binding`, 1, result.now)).toEqual({
          status: "refused",
          code: "invalid_source",
        });
      }
      const source = await write(proposal.path, proposal.content, "stable-choice");
      expect(await adopt(source, "stable-choice-binding", 1, result.now)).toMatchObject({
        status: "adopted",
      });
      const calls = async () =>
        Number(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt' AND status='succeeded'",
          ),
        );
      const trainingCalls = await calls();
      expect(trainingCalls).toBe(3);
      await wake("distilled", "policy feature band");
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND policy_binding_id='stable-choice-binding' AND outcome_code='evaluated'",
        ),
      ).toBe("1");
      expect(await calls()).toBe(trainingCalls);
      const revision = BigInt(
        await owner.sql("SELECT revision FROM clockgrove.partition_states LIMIT 1"),
      );
      const retired = await owner.submit({
        ...advanceCommand(owner.world, "remove-perceived-target", result.now, revision),
        type: "object.retire",
        payload: { schemaVersion: 1, objectId: result.targetObjectId, disposition: "discard" },
      });
      expect(retired.status, JSON.stringify([result.targetObjectId, retired.body])).toBe(200);
      await wake("novel", "policy feature band");
      expect(await calls()).toBe(trainingCalls + 1);
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND policy_binding_id='stable-choice-binding' AND outcome_code='novel'",
        ),
      ).toBe("1");
    },
    { modelRoutes: true },
  );
}, 120000);
