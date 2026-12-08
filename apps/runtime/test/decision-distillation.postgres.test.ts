import {
  JOURNAL_EVENT_REGISTRY,
  journalWakeTriage,
  judgeWake,
  VerifiedJournal,
} from "@clockgrove/application";
import {
  type DistillationDecisionChoice,
  type DocumentChangeReceipt,
  decodeBrowserScope,
  decodeOpaqueId,
} from "@clockgrove/contracts";
import {
  distillDecisionChoices,
  freezeCompiledPolicyInputs,
  scoreUtility,
} from "@clockgrove/kernel";
import {
  PostgreSqlJournal,
  PostgreSqlPolicyBindings,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { ACTOR, configurePolicyWake, grantPolicyAccess } from "./policy-wake-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/decision-distillation.postgres.test.ts";
it("adopts recorded actor choices, uses the matching policy and returns a novel wake to cognition", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(file, "fixture/reference", { prepare: grantPolicyAccess });
    return;
  }
  await withNativeWorldOwner(
    async (owner) => {
      const { configuration, post } = await configurePolicyWake(owner);
      const scope = decodeBrowserScope(owner.scope);
      const actorId = decodeOpaqueId(ACTOR, "ObjectId");
      const bindingScope = {
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        timelineId: scope.timelineId,
        actorId,
      };
      const auth = {
        tenantId: scope.tenantId,
        principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
        personaId: decodeOpaqueId("persona-runtime", "WorldPersonaId"),
        privacyCeiling: {
          version: 1 as const,
          allowedCategories: [
            "public_scene",
            "private_cognition",
            "operator_evidence",
            "conversation",
          ] as const,
        },
      };
      const result = await owner.withSqlClient(async (client) => {
        const reader = new PostgreSqlWorldOwnerReader(client);
        const route = await reader.route(auth, scope);
        const {
          document: { state },
        } = await reader.hydrate(auth, scope);
        const actor = state.entities.find((e) => e.objectId === actorId)!;
        const pack = await new PostgreSqlCommandOwner(client).behavior(auth, scope);
        const { trace } = scoreUtility(
          state,
          actor,
          state.simulationTime,
          pack.policy,
          "distillation-fixture",
        );
        const seen = trace.candidates.filter(
          (candidate) =>
            "targetObjectId" in candidate.action && candidate.features.perceived === 10000n,
        );
        const perceived =
          seen.find(
            (candidate) =>
              "targetObjectId" in candidate.action &&
              candidate.action.targetObjectId === "fixture.snack-dish",
          ) ?? seen[0];
        if (!perceived || !("targetObjectId" in perceived.action))
          throw new Error("fixture has no perceived target");
        const targetObjectId = perceived.action.targetObjectId;
        const inputs = [
          {
            kind: "need" as const,
            name: "appetite",
            feature: "hunger",
            bands: ["0", "1", "2", "3"] as const,
          },
          {
            kind: "perceived" as const,
            name: "nearby",
            targetObjectId,
            bands: ["no", "yes"] as const,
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
        const journal = new PostgreSqlJournal(client);
        const otherActor = decodeOpaqueId("fixture.dependent", "ObjectId");
        for (let i = 0; i < 21; i++) {
          const subject = {
            requestId: `fixture-vote-${i}`,
            objectId: i === 20 ? otherActor : actorId,
            sessionId: configuration.sessionId,
            messageId: `vote-${i}`,
            reason: "threshold",
            simulationTime: String(state.simulationTime),
            input: "Choose the declared routine",
            prompt: "",
            routines: [
              {
                id: "quiet",
                kind: "threshold",
                input: JSON.stringify(declaration.proposal),
                condition: JSON.stringify(inputManifest.values),
              },
            ],
          };
          const record = await judgeWake({
            subject,
            reserved: true,
            policy: {
              policyVersion: "fixture",
              modelAlias: "wake.triage",
              model: "fixture",
              confidenceThreshold: 8000,
              dailyBudgetMicrousd: 1000,
              dailyBudgetZone: "UTC",
              maxCostMicrousd: 1,
            },
            decider: {
              pick: async (question) => {
                expect(question.state).toContain("quiet");
                return {
                  status: "completed",
                  label: "compiled_routine",
                  confidence: 1,
                  model: "fixture",
                  latencyMs: 0,
                  costMicrousd: 1,
                };
              },
            },
          });
          await journalWakeTriage(
            new VerifiedJournal(journal, JOURNAL_EVENT_REGISTRY),
            {
              ...scope,
              partitionId: route.partitionId,
              streamId: route.streamId,
              authorization: auth,
            },
            record,
            journal,
          );
        }
        const events = await client.query(
          "SELECT event_id,partition_sequence,payload FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND event_type='WakeTriageRecorded' ORDER BY partition_sequence DESC",
          [scope.tenantId, scope.worldId, scope.timelineId],
        );
        const votes = events.rows as {
          event_id: string;
          partition_sequence: string;
          payload: Pick<DistillationDecisionChoice, "status" | "choice"> & { objectId: string };
        }[];
        const foreignId = votes.find((vote) => vote.payload.objectId === otherActor)?.event_id;
        if (foreignId === undefined)
          throw new Error("Expected the second actor's recorded decision");
        const choices: DistillationDecisionChoice[] = votes
          .filter((vote) => vote.payload.objectId === actorId)
          .map((row) => {
            return {
              ...declaration,
              scope: bindingScope,
              eventId: row.event_id,
              actorSequence: Number(row.partition_sequence),
              status: row.payload.status,
              choice: row.payload.choice,
            };
          });
        expect(choices).toHaveLength(20);
        const proposal = distillDecisionChoices({
          scope: bindingScope,
          consolidationId: "consolidation-fixture",
          choices,
          policy: { distillationMinimumChoices: 20, distillationWindow: 50 },
          grantedCapabilities: ["perception.list"],
        });
        if (proposal.status !== "proposed") throw new Error(proposal.reason);
        return { proposal, now: state.simulationTime, targetObjectId, foreignId };
      });
      const write = async (path: string, content: string, changeSetId: string) => {
        const response = await owner.request("/v1/runtime/actor-documents/change", {
          version: 1,
          ...owner.scope,
          actorId,
          changeSetId,
          operations: [{ op: "create", path, content }],
        });
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        return (response.body as DocumentChangeReceipt).documents[0]!.documentId;
      };
      const adopt = (documentId: string, bindingId: string) =>
        owner.withSqlClient((client) =>
          new PostgreSqlPolicyBindings(client).adopt({
            scope: bindingScope,
            sourceDocumentId: documentId,
            sourceVersion: 1,
            bindingId,
            adoptedAt: result.now,
            grantedCapabilities: ["perception.list"],
          }),
        );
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
        expect(await adopt(invalid, `${name}-choice-binding`)).toEqual({
          status: "refused",
          code: "invalid_source",
        });
      }
      const source = await write(proposal.path, proposal.content, "stable-choice");
      expect(await adopt(source, "stable-choice-binding")).toMatchObject({ status: "adopted" });
      const wake = (causalRoot: string) =>
        post("wake", {
          wake: {
            configurationId: configuration.id,
            causalRoot,
            reason: { kind: "heartbeat", heartbeatId: configuration.id },
            evidence: "policy feature band",
          },
        });
      await wake("distilled");
      await expect
        .poll(() =>
          owner.sql(
            "SELECT count(*) FROM clockgrove.actor_activations WHERE causal_root='distilled' AND status='completed'",
          ),
        )
        .toBe("1");
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND policy_binding_id='stable-choice-binding' AND outcome_code='evaluated'",
        ),
      ).toBe("1");
      expect(
        await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'"),
      ).toBe("0");
      const revision = BigInt(
        await owner.sql("SELECT revision FROM clockgrove.partition_states LIMIT 1"),
      );
      const retired = await owner.submit({
        ...advanceCommand(owner.world, "remove-perceived-target", result.now, revision),
        type: "object.retire",
        payload: { schemaVersion: 1, objectId: result.targetObjectId, disposition: "discard" },
      });
      expect(retired.status, JSON.stringify([result.targetObjectId, retired.body])).toBe(200);
      await wake("novel");
      await expect
        .poll(() =>
          owner.sql(
            "SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt' AND status='succeeded'",
          ),
        )
        .toBe("1");
      expect(
        await owner.sql(
          "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND policy_binding_id='stable-choice-binding' AND outcome_code='novel'",
        ),
      ).toBe("1");
    },
    { modelRoutes: true },
  );
}, 60000);
