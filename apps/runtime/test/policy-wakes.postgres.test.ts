import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { decodeCanonicalNode } from "@clockgrove/application";
import {
  type BoundPolicyEvaluation,
  type CompiledPolicyArtifact,
  type DocumentChangeReceipt,
  decodeBrowserScope,
  decodeConversationSession,
  decodeOpaqueId,
  decodeRunWalk,
  type SimTimeMs,
} from "@clockgrove/contracts";
import { evaluateBoundPolicy } from "@clockgrove/kernel";
import { PostgreSqlPolicyBindings } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/policy-wakes.postgres.test.ts";
const ACTOR = "fixture.companion";
const MEMBER = "local-reader-session";

for (const modelRoutes of [true, false]) {
  const name = modelRoutes
    ? "commits a pre-adoption Tell and recovers policy wakes after owner loss and reconfiguration without model calls"
    : "commits covered wakes with all model routes disabled and records uncovered model unavailability";
  it(name, async () => {
    if (!isNativeWorldOwnerChild()) {
      process.env.NATIVE_POLICY_SHADOW_SCRIPT = JSON.stringify([
        { kind: "answer", answer: { type: "choice", label: "stay:", confidence: 1 } },
        {
          kind: "answer",
          answer: { type: "choice", label: "seek-food:fixture.snack-dish", confidence: 1 },
        },
        { kind: "http", status: 503 },
        { kind: "answer", answer: { type: "choice", label: "stay:", confidence: 1 } },
      ]);
      await runNativeWorldOwnerProcess(FILE, modelRoutes ? "policy-shadow" : "fixture/reference", {
        testNamePattern: name,
        prepare: async (fixture) => {
          const { truthOf } = await import("./world-fixture.js");
          await truthOf(fixture)(
            `UPDATE clockgrove.world_memberships SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-observe','runtime:world-inspect','runtime:actor-govern','runtime:world-command'])), privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'`,
          );
        },
      });
      return;
    }
    await withNativeWorldOwner(
      async (owner) => {
        const created = await owner.request(
          "/v1/runtime/conversations/create",
          { version: 1, ...owner.scope, actorId: ACTOR },
          MEMBER,
        );
        expect(created.status, JSON.stringify(created.body)).toBe(200);
        const sessionId = decodeConversationSession(created.body).sessionId;
        const configuration = {
          id: "policy",
          sessionId,
          kind: "heartbeat",
          nextWakeAt: null,
          intervalMs: null,
          input: `fixture:use world.command ${JSON.stringify({ type: "social.tell", recipientId: "fixture.dependent", subjectId: "fixture.porch", relation: "shelters" })}`,
          priority: 1,
          enabled: true,
          compiledRoutine: "policy",
        };
        const post = async (op: string, fields: object) => {
          const response = await owner.request(
            `/v1/runtime/activations/${op}`,
            { version: 1, scope: owner.scope, actorId: ACTOR, ...fields },
            MEMBER,
          );
          expect(response.status, JSON.stringify({ body: response.body, logs: owner.logs() })).toBe(
            200,
          );
          return response.body;
        };
        await post("configure", { configuration, policy: { allowModel: true, modelBudget: 20 } });
        const wake = async (root: string) => {
          const delivery = {
            wake: {
              configurationId: "policy",
              causalRoot: root,
              reason: { kind: "heartbeat", heartbeatId: "policy" },
              evidence: root,
            },
          };
          await post("wake", delivery);
          await expect
            .poll(async () =>
              owner.sql(
                `SELECT count(*) FROM clockgrove.actor_activations WHERE causal_root='${root}' AND status='completed'`,
              ),
            )
            .toBe("1");
          // Compare settled retry receipts, after the asynchronous activation has completed.
          return post("wake", delivery);
        };
        const inspect = async (root: string) => {
          const runId = await owner.sql(
            `SELECT run_id FROM clockgrove.agent_runs WHERE input_message_id = (SELECT 'activation:' || activation_id FROM clockgrove.actor_activations WHERE causal_root='${root}')`,
          );
          const response = await owner.request(
            "/v1/runtime/runs/inspect",
            { version: 1, ...owner.scope, runId },
            MEMBER,
          );
          expect(response.status, JSON.stringify(response.body)).toBe(200);
          return decodeRunWalk(response.body).runs.find((run) => run.runId === runId)!;
        };
        if (modelRoutes) {
          await wake("before-adoption");
          expect(
            (await inspect("before-adoption")).steps.map((step) => [step.kind, step.status]),
          ).toEqual([
            ["context_retrieval", "succeeded"],
            ["model_attempt", "succeeded"],
            ["world_command_proposal", "succeeded"],
            ["commit", "succeeded"],
          ]);
          const told = JSON.parse(
            await owner.sql("SELECT payload FROM clockgrove.events WHERE event_type='social.told'"),
          );
          expect(decodeCanonicalNode(told.kernelEvent)).toMatchObject({
            attribution: { effectiveActorId: ACTOR },
            payload: {
              recipientId: "fixture.dependent",
              subjectId: "fixture.porch",
              relation: "shelters",
            },
          });
          expect(
            await owner.sql(
              "SELECT model_calls_reserved FROM clockgrove.actor_activation_policies",
            ),
          ).toBe("1");
          expect(
            await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'"),
          ).toBe("1");
        }
        const source = await readFile(
          new URL(
            "../../../packages/kernel/test/fixtures/compiled-policy/skills/snack-dish/SKILL.md",
            import.meta.url,
          ),
          "utf8",
        );
        const table = {
          schemaVersion: 1,
          inputs: [
            { kind: "need", name: "appetite", feature: "hunger", bands: ["0", "1", "2", "3"] },
          ],
          rules: [
            { when: [{ field: "appetite", band: "0" }], proposal: { kind: "stay" } },
            { when: [{ field: "appetite", band: "1" }], proposal: { kind: "stay" } },
            { when: [{ field: "appetite", band: "2" }], proposal: { kind: "stay" } },
            { when: [{ field: "appetite", band: "3" }], proposal: { kind: "stay" } },
          ],
          fallback: "return-to-cognition",
        };
        const content =
          source.slice(0, source.indexOf("```json")) +
          "```json\n" +
          JSON.stringify(table) +
          "\n```\n";
        const changed = await owner.request("/v1/runtime/actor-documents/change", {
          version: 1,
          ...owner.scope,
          actorId: ACTOR,
          changeSetId: "wake-source",
          operations: [{ op: "create", path: "skills/policy/SKILL.md", content }],
        });
        expect(changed.status, JSON.stringify(changed.body)).toBe(200);
        const documentId = (changed.body as DocumentChangeReceipt).documents[0]!.documentId;
        const scope = decodeBrowserScope(owner.scope);
        const now = BigInt(
          await owner.sql("SELECT simulation_time FROM clockgrove.partition_states LIMIT 1"),
        );
        const adopted = await owner.withSqlClient((client) =>
          new PostgreSqlPolicyBindings(client).adopt({
            scope: { ...scope, actorId: decodeOpaqueId(ACTOR, "ObjectId") },
            bindingId: "wake-binding",
            sourceDocumentId: documentId,
            sourceVersion: 1,
            adoptedAt: now as SimTimeMs,
            grantedCapabilities: ["perception.list"],
          }),
        );
        expect(adopted.status).toBe("adopted");
        const covered = await wake("covered");
        await post("configure", { configuration, policy: { allowModel: true, modelBudget: 20 } });
        const coveredRun = await inspect("covered");
        expect(coveredRun.steps.filter((step) => step.kind === "model_attempt")).toEqual([]);
        expect(
          coveredRun.steps.filter((step) => step.kind === "commit").map((step) => step.status),
        ).toEqual(["succeeded"]);
        const replay = async (run: typeof coveredRun, version: number) => {
          const policyStep = run.steps.find((step) => step.kind === "policy_evaluation")!;
          expect(policyStep.input?.privacyClass).toBe("private_cognition");
          const evaluation = decodeCanonicalNode(
            JSON.parse(policyStep.input!.text!)[1],
          ) as BoundPolicyEvaluation;
          const stored = await owner.withSqlClient((client) =>
            client.query(
              `SELECT b.artifact_hash, b.adoption_ordinal, a.artifact_bytes
             FROM clockgrove.actor_policy_bindings b JOIN clockgrove.compiled_policy_artifacts a
               USING (tenant_id, world_id, artifact_hash)
             WHERE (b.tenant_id,b.world_id,b.timeline_id,b.actor_id,b.binding_id,b.source_document_id,b.source_version)
                   = ($1,$2,$3,$4,$5,$6,$7)`,
              [
                owner.scope.tenantId,
                owner.scope.worldId,
                owner.scope.timelineId,
                ACTOR,
                evaluation.binding.bindingId,
                documentId,
                version,
              ],
            ),
          );
          expect(stored.rows).toHaveLength(1);
          const retained = stored.rows[0] as {
            artifact_bytes: Uint8Array;
            artifact_hash: string;
            adoption_ordinal: string;
          };
          expect(retained.artifact_hash).toBe(evaluation.artifactHash);
          expect(Number(retained.adoption_ordinal)).toBe(evaluation.binding.adoptionOrdinal);
          expect(createHash("sha256").update(retained.artifact_bytes).digest("hex")).toBe(
            retained.artifact_hash,
          );
          const artifact = decodeCanonicalNode(
            JSON.parse(new TextDecoder().decode(retained.artifact_bytes))[1],
          ) as CompiledPolicyArtifact;
          const reproduced = evaluateBoundPolicy(
            { status: "compiled", artifactHash: evaluation.artifactHash, artifact },
            evaluation.binding,
            evaluation.inputManifest,
          );
          const { worldRevision, ...sealed } = evaluation;
          expect(worldRevision).toMatch(/^[0-9]+$/u);
          expect(reproduced).toEqual(sealed);
          return reproduced.outcome;
        };
        expect(await replay(coveredRun, 1)).toMatchObject({
          status: "evaluated",
          proposal: { kind: "stay" },
        });
        if (!modelRoutes) {
          expect(coveredRun.steps.map((step) => step.kind)).toEqual([
            "context_retrieval",
            "policy_evaluation",
            "commit",
          ]);
          expect(
            await owner.sql(
              "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'policy-command:%' AND status='committed'",
            ),
          ).toBe("1");
          const response = await owner.request("/v1/runtime/actor-documents/change", {
            version: 1,
            ...owner.scope,
            actorId: ACTOR,
            changeSetId: "disable-coverage",
            operations: [
              {
                op: "patch",
                path: "skills/policy/SKILL.md",
                expectedVersion: 1,
                content: content + "\n",
              },
            ],
          });
          expect(response.status).toBe(200);
          // Talk permits client-chosen IDs. Only a durable activation changes provider retry semantics.
          const directMessage = {
            version: 1,
            ...owner.scope,
            sessionId,
            messageId: "activation:client-conversation",
            text: "Hello.",
          };
          for (let attempt = 0; attempt < 2; attempt++) {
            const reply = await owner.request("/v1/runtime/talk", directMessage, MEMBER);
            expect(reply.status).toBe(503);
          }
          expect(
            await owner.sql(
              "SELECT count(*) FROM clockgrove.conversation_messages WHERE message_id='activation:client-conversation:reply'",
            ),
          ).toBe("0");
          await wake("uncovered-no-routes");
          const unavailable = await inspect("uncovered-no-routes");
          expect(
            unavailable.steps
              .filter((step) => step.kind === "model_attempt")
              .map((step) => [step.status, step.outcomeCode]),
          ).toEqual([["failed", "model_unavailable"]]);
          expect(
            await owner.sql(
              "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'policy-command:%'",
            ),
          ).toBe("1");
          return;
        }
        expect(
          await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'"),
        ).toBe("1");
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND outcome_code='evaluated'",
          ),
        ).toBe("1");
        expect(
          await post("wake", {
            wake: {
              configurationId: "policy",
              causalRoot: "covered",
              reason: { kind: "heartbeat", heartbeatId: "policy" },
              evidence: "covered",
            },
          }),
        ).toEqual(covered);
        expect(
          await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow'"),
          JSON.stringify(owner.logs()),
        ).toBe("1");
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation'",
          ),
        ).toBe("1");
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.decision_cognition_reads WHERE command_id LIKE 'policy-command:%'",
          ),
        ).toBe("1");
        expect(
          await owner.sql("SELECT model_calls_reserved FROM clockgrove.actor_activation_policies"),
        ).toBe("2");
        expect(
          await owner.sql(
            "SELECT string_agg(outcome_code,',' ORDER BY step) FROM clockgrove.run_steps WHERE kind='policy_shadow'",
          ),
        ).toBe("agreeing");
        await wake("shadow-disagrees");
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow' AND outcome_code='disagreeing'",
          ),
        ).toBe("1");
        await wake("shadow-fails");
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow' AND status='failed'",
          ),
        ).toBe("1");
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.decision_cognition_reads WHERE command_id LIKE 'policy-command:%'",
          ),
        ).toBe("3");
        expect(
          JSON.parse(
            await owner.sql(
              "SELECT json_agg(payload) FROM clockgrove.events WHERE event_type='routine.selected' AND command_id LIKE 'policy-command:%'",
            ),
          ).map(
            (row: { kernelEvent: unknown }) =>
              (decodeCanonicalNode(row.kernelEvent) as { payload: unknown }).payload,
          ),
        ).toEqual(Array.from({ length: 3 }, () => ({ objectId: ACTOR, action: { kind: "stay" } })));
        expect(
          await owner.sql(
            "SELECT string_agg(DISTINCT model, ',') FROM clockgrove.run_steps WHERE kind='policy_shadow'",
          ),
        ).toBe("scripted/policy-shadow");
        expect(
          await owner.sql("SELECT model_calls_reserved FROM clockgrove.actor_activation_policies"),
        ).toBe("4");
        for (const [root, policy] of [
          ["shadow-disabled", { allowModel: false, modelBudget: 20 }],
          ["shadow-zero", { allowModel: true, modelBudget: 0 }],
          ["shadow-exhausted", { allowModel: true, modelBudget: 4 }],
        ] as const) {
          await post("configure", { configuration, policy });
          await wake(root);
          expect(
            await owner.sql(
              "SELECT model_calls_reserved FROM clockgrove.actor_activation_policies",
            ),
          ).toBe("4");
        }
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow' AND status='failed' AND model_calls=0 AND input_tokens=0 AND output_tokens=0 AND cost_microusd=0",
          ),
        ).toBe("3");
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.actor_activations WHERE causal_root IN ('shadow-disabled','shadow-zero','shadow-exhausted') AND status='completed'",
          ),
        ).toBe("3");
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.decision_cognition_reads WHERE command_id LIKE 'policy-command:%'",
          ),
        ).toBe("6");
        await post("configure", { configuration, policy: { allowModel: true, modelBudget: 5 } });
        await wake("shadow-last-allowance");
        expect(
          await owner.sql("SELECT model_calls_reserved FROM clockgrove.actor_activation_policies"),
        ).toBe("5");
        // The next scripted answer proves that the three denied shadows never reached the provider.
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow' AND outcome_code='agreeing'",
          ),
        ).toBe("2");
        await post("configure", { configuration, policy: { allowModel: true, modelBudget: 20 } });
        if (modelRoutes) {
          await owner.sql(
            `CREATE FUNCTION clockgrove.policy_reply_loss() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.phase='committing' AND OLD.phase='model_running' THEN RAISE EXCEPTION 'owner lost before reply'; END IF; RETURN NEW; END $$; CREATE TRIGGER policy_reply_loss BEFORE UPDATE ON clockgrove.conversation_turn_fibers FOR EACH ROW EXECUTE FUNCTION clockgrove.policy_reply_loss()`,
          );
          const lost = await owner.request(
            "/v1/runtime/activations/wake",
            {
              version: 1,
              scope: owner.scope,
              actorId: ACTOR,
              wake: {
                configurationId: "policy",
                causalRoot: "crash-retry",
                reason: { kind: "heartbeat", heartbeatId: "policy" },
                evidence: "crash-retry",
              },
            },
            MEMBER,
          );
          expect(lost.status).toBe(200);
          await expect
            .poll(() =>
              owner.sql(
                "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'policy-command:%' AND status='committed'",
              ),
            )
            .toBe("8");
          await owner.replace(true);
          await owner.sql(
            "DROP TRIGGER policy_reply_loss ON clockgrove.conversation_turn_fibers; DROP FUNCTION clockgrove.policy_reply_loss()",
          );
          await post("configure", {
            configuration: { ...configuration, compiledRoutine: "escalate" },
            policy: { allowModel: true, modelBudget: 20 },
          });
          await owner.clock.advance(60_001);
        }
        await wake("crash-retry");
        const recovered = await inspect("crash-retry");
        expect(recovered.steps.filter((step) => step.kind === "model_attempt")).toEqual([]);
        expect(recovered.steps.filter((step) => step.kind === "policy_evaluation")).toHaveLength(1);
        expect(
          recovered.steps.filter((step) => step.kind === "commit").map((step) => step.status),
        ).toEqual(["succeeded"]);
        expect(recovered.steps.filter((step) => step.kind === "policy_shadow")).toHaveLength(1);
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'policy-command:%' AND status='committed'",
          ),
        ).toBe("8");
        await post("configure", { configuration, policy: { allowModel: true, modelBudget: 20 } });
        const patch = async (next: string, version: number) => {
          const response = await owner.request("/v1/runtime/actor-documents/change", {
            version: 1,
            ...owner.scope,
            actorId: ACTOR,
            changeSetId: `wake-source-${version}`,
            operations: [
              {
                op: "patch",
                path: "skills/policy/SKILL.md",
                expectedVersion: version,
                content: next,
              },
            ],
          });
          expect(response.status, JSON.stringify(response.body)).toBe(200);
        };
        await patch(content + "\n", 1);
        await wake("stale");
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND outcome_code='stale'",
          ),
        ).toBe("1");
        expect(
          await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'"),
        ).toBe("2");
        const novelTable = {
          ...table,
          inputs: [{ ...table.inputs[0], bands: ["3"] }],
          rules: [{ when: [{ field: "appetite", band: "3" }], proposal: { kind: "stay" } }],
        };
        const novelContent =
          source.slice(0, source.indexOf("```json")) +
          "```json\n" +
          JSON.stringify(novelTable) +
          "\n```\n";
        await patch(novelContent, 2);
        expect(
          (
            await owner.withSqlClient((client) =>
              new PostgreSqlPolicyBindings(client).adopt({
                scope: { ...scope, actorId: decodeOpaqueId(ACTOR, "ObjectId") },
                bindingId: "novel-binding",
                sourceDocumentId: documentId,
                sourceVersion: 3,
                adoptedAt: now as SimTimeMs,
                grantedCapabilities: ["perception.list"],
              }),
            )
          ).status,
        ).toBe("adopted");
        await wake("novel");
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND outcome_code='novel'",
          ),
        ).toBe("1");
        expect(
          await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'"),
        ).toBe("3");
        expect(
          (
            await owner.withSqlClient((client) =>
              new PostgreSqlPolicyBindings(client).adopt({
                scope: { ...scope, actorId: decodeOpaqueId(ACTOR, "ObjectId") },
                bindingId: "expired-binding",
                sourceDocumentId: documentId,
                sourceVersion: 3,
                adoptedAt: (now - 86_400_001n) as SimTimeMs,
                grantedCapabilities: ["perception.list"],
              }),
            )
          ).status,
        ).toBe("adopted");
        await wake("expired");
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND outcome_code='expired'",
          ),
        ).toBe("1");
        expect(
          await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'"),
        ).toBe("4");
        for (const [root, status, version] of [
          ["stale", "invalidated", 1],
          ["novel", "abstained", 3],
          ["expired", "abstained", 3],
        ] as const) {
          expect(await replay(await inspect(root), version)).toMatchObject({
            status,
            reason: root,
          });
        }
        await post("configure", { configuration, policy: { allowModel: true, modelBudget: 0 } });
        await post("wake", {
          wake: {
            configurationId: "policy",
            causalRoot: "budget-zero",
            reason: { kind: "heartbeat", heartbeatId: "policy" },
            evidence: "budget-zero",
          },
        });
        await expect
          .poll(() =>
            owner.sql(
              "SELECT outcome FROM clockgrove.actor_activations WHERE causal_root='budget-zero'",
            ),
          )
          .toBe("budget_exhausted");
        expect(
          await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'"),
        ).toBe("4");
      },
      { modelRoutes },
    );
  }, 180_000);
}
