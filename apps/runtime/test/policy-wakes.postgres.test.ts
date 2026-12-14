import { createHash } from "node:crypto";
import { decodeCanonicalNode } from "@clockgrove/application";
import {
  type BoundPolicyEvaluation,
  type CompiledPolicyArtifact,
  type DecisionCognitionView,
  decodeRunWalk,
} from "@clockgrove/contracts";
import { evaluateBoundPolicy } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  ACTOR,
  adoptStayPolicy,
  configurePolicyWake,
  grantPolicyAccess,
  MEMBER,
} from "./policy-wake-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

import { physicalHead, recordPhysicalProgress } from "./world-owner/physical-progress.js";

const FILE = "apps/runtime/test/policy-wakes.postgres.test.ts";

/** The longest budget period `actor_activation_policies.budget_period_ms` allows: 30 days. */
const LONGEST_BUDGET_PERIOD_MS = 2_592_000_000;
/**
 * A budget period whose current window began under a second before `nowMs` and lasts about 30
 * days. Windows start at multiples of the period; with `windows = ceil(nowMs / longest)` (about
 * 700) and `period = floor(nowMs / windows)`, `nowMs` lies less than `windows` ms past window
 * `windows`'s start.
 */
const periodStartingAt = (nowMs: number) =>
  Math.floor(nowMs / Math.ceil(nowMs / LONGEST_BUDGET_PERIOD_MS));

for (const modelRoutes of [true, false]) {
  const name = modelRoutes
    ? "commits a pre-adoption Tell and records policy, shadow and fallback outcomes"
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
        prepare: grantPolicyAccess,
      });
      return;
    }
    await withNativeWorldOwner(
      (owner) =>
        owner.withSqlClient(async (client) => {
          // Reuse this world's admin connection for observations between public requests.
          const readScalar = async (query: string) => {
            const { rows } = await client.query(query);
            expect(rows.length).toBeLessThanOrEqual(1);
            return String(Object.values(rows[0] ?? {})[0] ?? "");
          };
          const {
            configuration,
            post,
            postHeartbeat,
            wake: settledWake,
          } = await configurePolicyWake(
            owner,
            `fixture:use world.command ${JSON.stringify({ type: "social.tell", recipientId: "fixture.dependent", subjectId: "fixture.porch", relation: "shelters" })}`,
          );
          const { sessionId } = configuration;
          // The model budget renews each wall-clock period (issue 358), hourly by default: a run
          // that crossed an hour boundary read its reservations back as 0 (issue 1296). The test
          // owns its window instead, so every count and budget refusal below shares one period.
          await post("configure", {
            configuration,
            policy: {
              allowModel: true,
              modelBudget: 20,
              budgetPeriodMs: periodStartingAt(owner.clock.now()),
            },
          });
          const countModelAttempts = () =>
            readScalar("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'");
          const wake = async (root: string) => {
            const first = await settledWake(root);
            // Compare settled retry receipts, after the asynchronous activation has completed.
            return root === "covered" && modelRoutes ? postHeartbeat(root) : first;
          };
          const inspect = async (root: string) => {
            const runId = await readScalar(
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
              await readScalar(
                "SELECT payload::text FROM clockgrove.events WHERE event_type='social.told'",
              ),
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
              await readScalar(
                "SELECT model_calls_reserved FROM clockgrove.actor_activation_policies",
              ),
            ).toBe("1");
            expect(await countModelAttempts()).toBe("1");
          }
          const { documentId, content, adopt, patch, now, novel } = await adoptStayPolicy(owner);
          const covered = await wake("covered");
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
            const stored = await client.query(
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
            const response = await owner.request(
              "/v1/runtime/decision-cognition",
              {
                version: 1,
                ...owner.scope,
                runId: run.runId,
              },
              MEMBER,
            );
            expect(response.status, JSON.stringify(response.body)).toBe(200);
            const chain = response.body as Extract<DecisionCognitionView, { status: "available" }>;
            expect(chain.policy).toEqual({
              evaluationId: policyStep.evaluationId,
              runId: run.runId,
              evaluation,
              binding: {
                bindingId: evaluation.binding.bindingId,
                version: Number(retained.adoption_ordinal),
              },
              artifactHash: retained.artifact_hash,
              skill: { documentId, version, sourceHash: artifact.source.sourceHash },
              ...(evaluation.outcome.status === "evaluated"
                ? { action: evaluation.outcome.proposal }
                : {}),
            });
            expect([chain.page, chain.pageSize, chain.nextPage, chain.revisions]).toEqual([
              0,
              64,
              null,
              [],
            ]);
            if (evaluation.outcome.status === "evaluated") {
              const decision = JSON.parse(
                await readScalar(
                  `SELECT json_build_object('commandId', command_id, 'draftIndex', draft_index)::text FROM clockgrove.decision_cognition_reads WHERE command_id='${policyStep.evaluationId!.replace("policy-evaluation:", "policy-command:")}'`,
                ),
              );
              const committed = await owner.request(
                "/v1/runtime/decision-cognition",
                { version: 1, ...owner.scope, ...decision },
                MEMBER,
              );
              expect(committed.status, JSON.stringify(committed.body)).toBe(200);
              expect((committed.body as typeof chain).policy).toEqual(chain.policy);
            }
            if (run.runId === coveredRun.runId) {
              const membership = await client.query(
                "SELECT privacy_ceiling FROM clockgrove.world_memberships",
              );
              const ceiling = (
                membership.rows[0] as {
                  privacy_ceiling: { version: number; allowedCategories: string[] };
                }
              ).privacy_ceiling;
              await client.query(
                "UPDATE clockgrove.world_memberships SET privacy_ceiling=$1::jsonb",
                [
                  JSON.stringify({
                    ...ceiling,
                    allowedCategories: ceiling.allowedCategories.filter(
                      (c) => c !== "private_cognition",
                    ),
                  }),
                ],
              );
              const withheld = await owner.request(
                "/v1/runtime/decision-cognition",
                { version: 1, ...owner.scope, runId: run.runId },
                MEMBER,
              );
              expect(withheld).toEqual({ status: 200, body: { version: 1, status: "withheld" } });
              await client.query(
                "UPDATE clockgrove.world_memberships SET privacy_ceiling=$1::jsonb",
                [JSON.stringify(ceiling)],
              );
            }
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
              await readScalar(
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
            for (const messageId of ["direct-unavailable", "activation:direct-unavailable"]) {
              const direct = await owner.request(
                "/v1/runtime/talk",
                {
                  version: 1,
                  ...owner.scope,
                  sessionId,
                  messageId,
                  text: "Hello.",
                },
                MEMBER,
              );
              expect(direct.status).toBe(503);
              expect(
                await readScalar(
                  `SELECT count(*) FROM clockgrove.conversation_messages WHERE message_id='${messageId}:reply'`,
                ),
              ).toBe("0");
            }
            await wake("uncovered-no-routes");
            const unavailable = await inspect("uncovered-no-routes");
            expect(
              unavailable.steps
                .filter((step) => step.kind === "model_attempt")
                .map((step) => [step.status, step.outcomeCode]),
            ).toEqual([["failed", "model_unavailable"]]);
            expect(
              await readScalar(
                "SELECT count(*) FROM clockgrove.command_receipts WHERE command_id LIKE 'policy-command:%'",
              ),
            ).toBe("1");
            return;
          }
          expect(await countModelAttempts()).toBe("1");
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND outcome_code='evaluated'",
            ),
          ).toBe("1");
          expect(await postHeartbeat("covered")).toEqual(covered);
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow'",
            ),
            JSON.stringify(owner.logs()),
          ).toBe("1");
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation'",
            ),
          ).toBe("1");
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.decision_cognition_reads WHERE command_id LIKE 'policy-command:%'",
            ),
          ).toBe("1");
          expect(
            await readScalar(
              "SELECT model_calls_reserved FROM clockgrove.actor_activation_policies",
            ),
          ).toBe("2");
          expect(
            await readScalar(
              "SELECT string_agg(outcome_code,',' ORDER BY step) FROM clockgrove.run_steps WHERE kind='policy_shadow'",
            ),
          ).toBe("agreeing");
          await wake("shadow-disagrees");
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow' AND outcome_code='disagreeing'",
            ),
          ).toBe("1");
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.actor_policy_retirements WHERE binding_id='wake-binding'",
            ),
          ).toBe("1");
          await adopt("replacement-after-shadow-disagreement", 1);
          const beforeFailure = await physicalHead(owner);
          await wake("shadow-fails");
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow' AND status='failed'",
            ),
          ).toBe("1");
          const failedRun = await inspect("shadow-fails");
          expect(failedRun.steps).toContainEqual(
            expect.objectContaining({
              kind: "policy_shadow",
              status: "failed",
              model: "scripted/policy-shadow",
            }),
          );
          const evaluationId = failedRun.steps.find((step) => step.kind === "policy_evaluation")!
            .evaluationId!;
          const commandId = evaluationId.replace("policy-evaluation:", "policy-command:");
          await recordPhysicalProgress(owner, beforeFailure, "model", commandId, FILE, name);
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.decision_cognition_reads WHERE command_id LIKE 'policy-command:%'",
            ),
          ).toBe("3");
          expect(
            JSON.parse(
              await readScalar(
                "SELECT json_agg(payload)::text FROM clockgrove.events WHERE event_type='routine.selected' AND command_id LIKE 'policy-command:%'",
              ),
            ).map(
              (row: { kernelEvent: unknown }) =>
                (decodeCanonicalNode(row.kernelEvent) as { payload: unknown }).payload,
            ),
          ).toEqual(
            Array.from({ length: 3 }, () => ({ objectId: ACTOR, action: { kind: "stay" } })),
          );
          expect(
            await readScalar(
              "SELECT string_agg(DISTINCT model, ',') FROM clockgrove.run_steps WHERE kind='policy_shadow'",
            ),
          ).toBe("scripted/policy-shadow");
          expect(
            await readScalar(
              "SELECT model_calls_reserved FROM clockgrove.actor_activation_policies",
            ),
          ).toBe("4");
          for (const [root, policy] of [
            ["shadow-disabled", { allowModel: false, modelBudget: 20 }],
            ["shadow-zero", { allowModel: true, modelBudget: 0 }],
            ["shadow-exhausted", { allowModel: true, modelBudget: 4 }],
          ] as const) {
            await post("configure", { configuration, policy });
            await wake(root);
            expect(
              await readScalar(
                "SELECT model_calls_reserved FROM clockgrove.actor_activation_policies",
              ),
            ).toBe("4");
          }
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow' AND status='failed' AND model_calls=0 AND input_tokens=0 AND output_tokens=0 AND cost_microusd=0",
            ),
          ).toBe("3");
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.actor_activations WHERE causal_root IN ('shadow-disabled','shadow-zero','shadow-exhausted') AND status='completed'",
            ),
          ).toBe("3");
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.decision_cognition_reads WHERE command_id LIKE 'policy-command:%'",
            ),
          ).toBe("6");
          await post("configure", { configuration, policy: { allowModel: true, modelBudget: 5 } });
          await wake("shadow-last-allowance");
          expect(
            await readScalar(
              "SELECT model_calls_reserved FROM clockgrove.actor_activation_policies",
            ),
          ).toBe("5");
          // The next scripted answer proves that the three denied shadows never reached the provider.
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_shadow' AND outcome_code='agreeing'",
            ),
          ).toBe("2");
          await post("configure", { configuration, policy: { allowModel: true, modelBudget: 20 } });
          await patch(content + "\n", 1);
          await wake("stale");
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND outcome_code='stale'",
            ),
          ).toBe("1");
          expect(await countModelAttempts()).toBe("2");
          await patch(novel, 2);
          await adopt("novel-binding", 3);
          await wake("novel");
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND outcome_code='novel'",
            ),
          ).toBe("1");
          expect(await countModelAttempts()).toBe("3");
          await adopt("expired-binding", 3, now - 86_400_001n);
          await wake("expired");
          expect(
            await readScalar(
              "SELECT count(*) FROM clockgrove.run_steps WHERE kind='policy_evaluation' AND outcome_code='expired'",
            ),
          ).toBe("1");
          expect(await countModelAttempts()).toBe("4");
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
          await postHeartbeat("budget-zero");
          await expect
            .poll(() =>
              readScalar(
                "SELECT outcome FROM clockgrove.actor_activations WHERE causal_root='budget-zero'",
              ),
            )
            .toBe("budget_exhausted");
          expect(await countModelAttempts()).toBe("4");
        }),
      { modelRoutes },
    );
  }, 180_000);
}
