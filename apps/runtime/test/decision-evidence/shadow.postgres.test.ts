// test-tier: 0
// test-seconds: 3.1
// test-claim: Shadow decision picks are journaled without changing the world and replay identically
//   with models off

import {
  decisionShadowDeclarations,
  decisionShadowReport,
  decodeCanonicalNode,
  encodeCanonicalNode,
  JOURNAL_EVENT_REGISTRY,
  journalDecisionShadow,
  replayUtilityCommand,
  runDecisionShadow,
  VerifiedJournal,
  worldStateHash,
} from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { type DecisionTrace, decodeWorldScenario, validateUtilityPolicy } from "@clockgrove/domain";
import { executeWorldKernel, planningRequestFor, type WorldKernelInput } from "@clockgrove/kernel";
import {
  createModelGateway,
  decisionAlias,
  InMemoryModelBudget,
  ScriptedDecider,
} from "@clockgrove/model-gateway";
import { PostgreSqlJournal } from "@clockgrove/persistence";
import { describe, expect, it } from "vitest";
import { RUBRIC_PILOT_MODEL } from "../../src/actor-model.js";
import { gatewayShadowDecider, utilityDriver } from "../../src/decision-shadow.js";
import { decodeWorldCommandInput, PostgreSqlCommandOwner } from "../../src/world-commands.js";
import { advanceCommand, kernelModel, pureStep } from "../world-fixture.js";
import { fixtureForkAuthor } from "../world-owner/fork.js";
import {
  inspectNativeWorldOwner,
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "../world-owner/native-harness.js";

const FILE = "apps/runtime/test/decision-evidence/shadow.postgres.test.ts";

const ambiguity = {
  schemaVersion: 2,
  conditions: [{ kind: "score-margin", maxMarginBp: 10_000 }],
} as const;
const decisionPoints = {
  schemaVersion: 1,
  points: [
    {
      id: "routine.close-call",
      trigger: { kind: "declared-ambiguity" },
      candidates: "kernel-valid",
      signatureScope: "actor",
      marginBuckets: { noneMax: 0n, smallMax: 1_000_000n },
      features: ["hunger", "thirst"],
      modelAlias: "shadow.default",
      confidenceThreshold: 6500,
      budget: { maxCalls: 10, maxMicrousd: 1000 },
      fallback: "utility-top-pick",
    },
  ],
} as const;

/** The pack's own utility policy extended with the declarations, run through the pack validator. */
function declaredFromPack(packPolicy: {
  readonly utility?: unknown;
  readonly wellbeing?: unknown;
}) {
  const utility = { ...(packPolicy.utility as object), ambiguity, decisionPoints };
  validateUtilityPolicy(utility, packPolicy.wellbeing as never);
  const declared = decisionShadowDeclarations(utility);
  if (declared?.ambiguity === undefined) throw new Error("expected declarations");
  return { ...declared, ambiguity: declared.ambiguity };
}

describe("decision-model shadow tier over PostgreSQL and the native owner", () => {
  it.skipIf(isNativeWorldOwnerChild())(
    "owns the native runtime and PostgreSQL",
    async () => {
      await runNativeWorldOwnerProcess(FILE);
    },
    210_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    "acts on admitted utility choices and replays ordered receipts without calling the gateway",
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const { world, scope, sql } = owner;
        const context = constructTrustedExecutionContext({
          ...fixtureForkAuthor(owner, "live-decisions"),
          grants: ["runtime:world-command"],
          privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
        });
        const model = RUBRIC_PILOT_MODEL.aliases[0]!.routes[0]!.model;
        const script = (...labels: string[]) =>
          new ScriptedDecider({
            [`vercel-ai-gateway/${model}`]: labels.map((label) => ({
              kind: "answer",
              answer: { type: "choice", label, confidence: 1 },
              costUsd: 0,
            })),
          });
        const scripted = script("stay:", "outside-the-menu");
        const driverFor = (scripted: ScriptedDecider) =>
          utilityDriver(
            { WORLD_MODEL_CONFIG: JSON.stringify(RUBRIC_PILOT_MODEL) },
            (operation) => owner.withSqlClient(operation),
            scripted,
          );
        const policy = declaredFromPack(world.behavior.policy);
        const utility = {
          ...world.behavior.policy.utility!,
          ambiguity: policy.ambiguity,
          decisionPoints: {
            ...policy.decisionPoints,
            points: policy.decisionPoints.points.map((point) => ({
              ...point,
              modelAlias: RUBRIC_PILOT_MODEL.alias,
            })),
          },
        };
        const pack = { ...world.behavior, policy: { ...world.behavior.policy, utility } };
        let initial: WorldKernelInput | undefined;
        let interruptSettlement = true;
        let refuseAlternative = false;
        class DeclaredOwner extends PostgreSqlCommandOwner {
          override behaviorPorts(...args: Parameters<PostgreSqlCommandOwner["behaviorPorts"]>) {
            const ports = super.behaviorPorts(...args);
            return {
              ...ports,
              behavior: { ...ports.behavior, behaviorFor: async () => pack },
              kernel: (input: WorldKernelInput) => {
                initial ??= input;
                if (interruptSettlement && typeof input.utilityAnswers?.[0] === "object") {
                  interruptSettlement = false;
                  throw new Error("interrupted utility settlement");
                }
                // Constrain only the changed action trial to exercise the kernel refusal.
                if (refuseAlternative && input.utilityAnswers?.[0] === "stay:") {
                  refuseAlternative = false;
                  if (
                    input.input.kind !== "command" ||
                    input.input.command.type !== "world.advance"
                  )
                    throw new Error("expected advance");
                  const original = input.input.command;
                  const command = { ...original, payload: { ...original.payload, maxEvents: 0 } };
                  const trial = executeWorldKernel({
                    ...input,
                    input: { kind: "command", command },
                  });
                  expect(trial).toMatchObject({
                    ok: false,
                    error: { code: "invalid-input", path: "payload.maxEvents" },
                  });
                  return trial;
                }
                return executeWorldKernel(input);
              },
            };
          }
        }
        const run = async (key: string, time: bigint, commandOwner: DeclaredOwner) => {
          initial = undefined;
          const input = decodeWorldCommandInput({
            schemaVersion: 1,
            ...scope,
            routingEpoch: "1",
            authorityEpoch: "1",
            command: encodeCanonicalNode(advanceCommand(world, key, time, null)),
          });
          if (interruptSettlement) {
            await expect(commandOwner.submit(input, context)).rejects.toThrow(
              "interrupted utility settlement",
            );
            expect(scripted.calls).toHaveLength(2);
            expect(
              await sql(
                `SELECT status || '|' || (utility_dispatch IS NOT NULL)::text || '|' ||
                        (utility_answer IS NOT NULL)::text
                   FROM clockgrove.command_receipts WHERE command_id='${key}'`,
              ),
            ).toBe("pending|true|true");
          }
          const result = await commandOwner.submit(input, context);
          expect(result.outcome).toBe("committed");
          const encoded: unknown = JSON.parse(
            await sql(
              `SELECT result#>'{projectionDelta,utilityDecisions}' FROM clockgrove.command_receipts WHERE command_id='${key}'`,
            ),
          );
          expect(JSON.stringify(encoded)).not.toContain("outside-the-menu");
          const replay = replayUtilityCommand(initial!, encoded).result;
          expect(result.value).toMatchObject({ stateHash: worldStateHash(replay.state) });
          expect(decodeCanonicalNode(encoded)).toMatchObject(
            replay.utilityDecisions!.map(({ record }) => ({ record })),
          );
          expect((await commandOwner.submit(input, context)).value).toEqual(result.value);
          return replay;
        };
        await owner.withSqlClient(async (client) => {
          const commands = new DeclaredOwner(
            client,
            undefined,
            undefined,
            undefined,
            undefined,
            driverFor(scripted),
          );
          const replay = await run("live-decisions", 160_000n, commands);
          const [first, second] = replay.utilityDecisions!.map((item) => item.record);
          expect(first).toMatchObject({
            pointId: "routine.close-call",
            status: "picked",
            modelChoice: "stay:",
            choice: "stay:",
          });
          expect(first!.fallback).not.toBe("stay:");
          expect(first!.options).toContainEqual({ key: "stay:", description: "stay:" });
          expect(
            replay.decisionDrafts.filter((d) => d.kind === "routine")[0]?.decision,
          ).toMatchObject({ selectedAction: { kind: "stay" } });
          expect(second).toMatchObject({
            status: "invalid",
            modelChoice: null,
            choice: second!.fallback,
          });
          const off = await run("live-off", 320_000n, new DeclaredOwner(client));
          expect(off.utilityDecisions?.length).toBeGreaterThan(0);
          for (const { record } of off.utilityDecisions!)
            expect(record).toMatchObject({ status: "off", choice: record.fallback });
          expect(scripted.calls).toHaveLength(2);
        });
        await owner.replace(true);
        expect((await inspectNativeWorldOwner(owner)).partition.document.state.simulationTime).toBe(
          320_000n,
        );
        expect(scripted.calls).toHaveLength(2);

        await owner.reset();
        await owner.withSqlClient(async (client) => {
          const bounded = script("stay:", "stay:");
          const commands = new DeclaredOwner(
            client,
            undefined,
            undefined,
            undefined,
            undefined,
            driverFor(bounded),
          );
          refuseAlternative = true;
          const limited = (await run("limited", 160_000n, commands)).utilityDecisions![0]!.record;
          expect(refuseAlternative).toBe(false);
          expect(limited.options).toContainEqual({ key: "stay:", description: "stay:" });
          expect(limited).toMatchObject({
            status: "invalid",
            modelChoice: null,
            choice: limited.fallback,
          });
          expect(bounded.calls).toHaveLength(2);
          await sql(
            `INSERT INTO clockgrove.world_modes(tenant_id, world_id, timeline_id, space_id, mode, reason, principal_id)
             SELECT tenant_id, world_id, timeline_id, space_id, 'restricted', 'subscription_lapsed', principal_id
               FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`,
          );
          const restricted = (await run("restricted", 320_000n, commands)).utilityDecisions![0]!
            .record;
          expect(restricted).toMatchObject({ status: "unavailable", choice: restricted.fallback });
          expect(bounded.calls).toHaveLength(2);
        });
      });
    },
    210_000,
  );

  it.skipIf(!isNativeWorldOwnerChild())(
    "journals shadow picks without changing the world, replays them identically and runs unchanged with models off",
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const { world, scope, sql } = owner;
        const model = kernelModel(world);
        const command = advanceCommand(world, "shadow-decisions", 160_000n, null);
        const step = pureStep(world, model, command);
        const subjects = step.decisionDrafts
          .filter((draft) => draft.kind === "routine")
          .map((draft) => ({
            commandId: command.commandId,
            trace: draft.decision as DecisionTrace,
          }));
        expect((await owner.submit(command)).status).toBe(200);
        const policy = declaredFromPack(world.behavior.policy);

        // Script: the first decision agrees with utility confidently, the second disagrees and is low confidence.
        const requests = subjects.map((subject) =>
          planningRequestFor(subject.trace, policy.ambiguity, command.commandId),
        );
        const keys = requests.map((request) =>
          (request?.candidates ?? []).map(
            (candidate) => `${candidate.action.kind}:${candidate.action.targetObjectId ?? ""}`,
          ),
        );
        const utility = requests.map(
          (request) =>
            `${request?.fallbackAction.kind}:${request?.fallbackAction.targetObjectId ?? ""}`,
        );
        const other = keys.map((list, index) => list.find((key) => key !== utility[index]) ?? "");
        const alias = decisionAlias({
          alias: "shadow.default",
          model: "perplexity/pplx-decider-v1.2",
        });
        const decider = new ScriptedDecider({
          [alias.route.id]: [
            {
              kind: "answer",
              answer: { type: "choice", label: utility[0] ?? "", confidence: 0.8 },
              costUsd: 0.000028,
            },
            {
              kind: "answer",
              answer: { type: "choice", label: other[1] ?? "", confidence: 0.55 },
              costUsd: 0.000028,
            },
            {
              kind: "answer",
              answer: { type: "choice", label: "cant_tell", confidence: 0.9 },
              costUsd: 0.000028,
            },
            {
              kind: "answer",
              answer: { type: "choice", label: other[1] ?? "", confidence: 0.55 },
              costUsd: 0.000028,
            },
            {
              kind: "answer",
              answer: { type: "choice", label: utility[0] ?? "", confidence: 0.8 },
            },
          ],
        });
        let calls = 0;
        const gateway = createModelGateway({
          aliases: [],
          adapters: {},
          decisionAliases: [alias],
          decisionAdapters: {
            "vercel-ai-gateway": {
              decide: (call) => {
                calls += 1;
                return decider.decide(call);
              },
            },
          },
          budget: new InMemoryModelBudget(() => 2000),
          accounting: { record: () => undefined, recordDecision: () => undefined },
        });
        const shadow = gatewayShadowDecider(gateway, {
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          actorId: "decision-shadow",
        });

        const state = (await inspectNativeWorldOwner(owner)).partition.document;

        // Models off: nothing is called and nothing is journaled.
        expect(
          await runDecisionShadow({ subjects, declarations: policy, decider: undefined }),
        ).toEqual([]);

        const records = await runDecisionShadow({
          subjects,
          declarations: policy,
          decider: shadow,
        });
        const sent = decider.calls[0];
        // Every shown value carries its scale; the legend states unit, range and meaning once.
        expect(sent?.state).toMatch(/State: health \d+\/10000 \([\d.]+%\), hunger \d+\/10000/);
        expect(sent?.state).toContain(
          "Feature scales:\n- health: basis points from 0 to 10000; the actor's health",
        );
        expect(sent?.state).not.toContain("score");
        expect(JSON.stringify(sent?.question)).not.toContain("score");
        const options = sent?.question.type === "choice" ? Object.keys(sent.question.options) : [];
        expect(options).toEqual([...(keys[0] ?? [])].sort().concat("cant_tell"));
        // 10000 basis points: the bound is the record's best score.
        const best = (records[0]?.candidates ?? [])
          .map((candidate) => BigInt(candidate.score))
          .reduce((left, right) => (left > right ? left : right));
        expect(records[0]?.utilityMargin).toMatchObject({
          maxMargin: String(best),
          withinDeclaredMargin: true,
        });
        expect(records.map((record) => record.shadow.status)).toEqual(["picked", "low-confidence"]);
        expect(records.map((record) => record.utilityChoice)).toEqual(utility);
        expect(records[1]?.shadow.choice).toBe(other[1]);
        expect(records[0]).toMatchObject({
          model: "perplexity/pplx-decider-v1.2",
          costMicrousd: 28,
          llm: { status: "not-run" },
        });

        const route = (
          await sql(
            "SELECT partition_id || '|' || space_id || '|' || stream_id FROM clockgrove.streams LIMIT 1",
          )
        ).split("|");
        const [partitionId = "", spaceId = "", streamId = ""] = route;
        await owner.withSqlClient(async (client) => {
          const raw = new PostgreSqlJournal(client);
          const journal = new VerifiedJournal(raw, JOURNAL_EVENT_REGISTRY);
          const shadowScope = {
            authorization: {
              tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
              principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
              privacyCeiling: decodePrivacyCeiling({
                version: 1,
                allowedCategories: ["operator_evidence"],
              }),
            },
            ...scope,
            partitionId,
            spaceId,
            streamId,
          };
          for (const record of records)
            await journalDecisionShadow(journal, shadowScope, record, raw);
          // An exact retry is idempotent.
          for (const record of records)
            await journalDecisionShadow(journal, shadowScope, record, raw);
        });
        expect(
          await sql(
            "SELECT count(*) FROM clockgrove.events WHERE event_type='DecisionShadowRecorded'",
          ),
        ).toBe("2");

        // Replay reads the journal and never calls the model; the world is unchanged.
        const callsBefore = calls;
        await owner.replace(true);
        expect(calls).toBe(callsBefore);
        expect((await inspectNativeWorldOwner(owner)).partition.document).toEqual(state);

        // A second real run over the same committed decisions repeats each real signature; the
        // model abstains with the reserved option on the first and stays low-confidence on the second.
        const again = await runDecisionShadow({ subjects, declarations: policy, decider: shadow });
        expect(again.map((record) => record.shadow.status)).toEqual([
          "cant-tell",
          "low-confidence",
        ]);
        expect(again.map((record) => record.signature)).toEqual(
          records.map((record) => record.signature),
        );
        const report = decisionShadowReport([...records, ...again]);
        expect(report.points[0]).toMatchObject({
          decisions: 4,
          answered: 3,
          agreed: 1,
          lowConfidence: 2,
          cantTell: 1,
        });
        expect(report.points[0]?.withinMargin).toEqual({
          decisions: 4,
          answered: 3,
          agreed: 1,
          agreementRate: 1 / 3,
        });
        expect(report.points[0]?.outsideMargin.decisions).toBe(0);
        expect(report.points[0]?.unknownCostCalls).toBe(0);
        const scoped = (scope: {
          actorIds?: readonly string[];
          archetypes?: readonly string[];
        }) => ({
          ...policy,
          decisionPoints: {
            ...policy.decisionPoints,
            points: policy.decisionPoints.points.map((point) => ({ ...point, scope })),
          },
        });
        const decodePolicy = (declarations: typeof policy) => {
          const { contentHash, ...pack } = world.behavior;
          const wire = JSON.parse(
            JSON.stringify(
              {
                schemaVersion: 1,
                pack: {
                  ...pack,
                  policy: { ...pack.policy, utility: { ...pack.policy.utility, ...declarations } },
                },
                initialState: {
                  schemaVersion: 1,
                  tenantId: scope.tenantId,
                  worldId: scope.worldId,
                  timelineId: scope.timelineId,
                  partitionId: world.birth.state.partitionId,
                  revision: "0",
                  simulationTime: "0",
                  weather: { rainIntensity: 0 },
                  spatialFrames: world.birth.state.spatialFrames,
                  entities: [],
                },
              },
              (_key, value) => (typeof value === "bigint" ? value.toString() : value),
            ),
          );
          return decodeWorldScenario(wire, contentHash).pack.policy.utility;
        };
        expect(decodePolicy(policy)?.decisionPoints?.points[0]).not.toHaveProperty("scope");
        expect(
          decodePolicy(scoped({ actorIds: ["actor-not-present"] }))?.decisionPoints?.points[0]
            ?.scope,
        ).toEqual({ actorIds: ["actor-not-present"] });
        // Sampling stays at the declared 1e12 margin; a separate cohort margin between the two real
        // gaps classifies one decision within and the other outside, through the real path.
        const cohortDecider = new ScriptedDecider({
          [alias.route.id]: [
            {
              kind: "answer",
              answer: { type: "choice", label: utility[0] ?? "", confidence: 0.8 },
            },
            { kind: "answer", answer: { type: "choice", label: other[1] ?? "", confidence: 0.8 } },
          ],
        });
        const gaps = records.map((record) => BigInt(record.utilityMargin?.gap ?? "0"));
        const [high = 0n, low = 0n] = [...gaps].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
        expect(high).toBeGreaterThan(low);
        const cohorts = await runDecisionShadow({
          subjects,
          declarations: { ...policy, cohortMargin: low },
          decider: gatewayShadowDecider(
            createModelGateway({
              aliases: [],
              adapters: {},
              decisionAliases: [alias],
              decisionAdapters: { "vercel-ai-gateway": cohortDecider },
              budget: new InMemoryModelBudget(() => 2000),
              accounting: { record: () => undefined, recordDecision: () => undefined },
            }),
            { tenantId: scope.tenantId, worldId: scope.worldId, actorId: "decision-shadow" },
          ),
        });
        expect(cohorts.map((record) => record.utilityMargin?.maxMargin)).toEqual([
          String(low),
          String(low),
        ]);
        const cohortReport = decisionShadowReport(cohorts).points[0];
        expect(cohortReport?.withinMargin.decisions).toBe(1);
        expect(cohortReport?.outsideMargin.decisions).toBe(1);
        expect(
          cohorts.find((record) => record.utilityMargin?.withinDeclaredMargin === false)
            ?.utilityMargin?.gap,
        ).toBe(String(high));
        const historical = records.map(({ utilityMargin: _margin, ...record }) => record);
        expect(decisionShadowReport(historical).points[0]?.unclassifiedMargin.decisions).toBe(2);
        const excluded = scoped({ actorIds: ["actor-not-present"] });
        validateUtilityPolicy(
          { ...(world.behavior.policy.utility as object), ...excluded },
          world.behavior.policy.wellbeing as never,
        );
        expect(
          await runDecisionShadow({ subjects, declarations: excluded, decider: shadow }),
        ).toEqual([]);
        const chosen = subjects[0];
        if (chosen === undefined) throw new Error("fixture decision missing");
        const onlyActor = await runDecisionShadow({
          subjects: [chosen],
          declarations: scoped({ actorIds: [chosen.trace.objectId] }),
          decider: shadow,
        });
        expect(onlyActor.map((record) => record.objectId)).toEqual([chosen.trace.objectId]);
        expect(decisionShadowReport(onlyActor).points[0]?.unknownCostCalls).toBe(1);
        const archetype = await runDecisionShadow({
          subjects: [{ ...chosen, archetype: "fixture-needs-actor" }],
          declarations: scoped({ archetypes: ["fixture-needs-actor"] }),
          decider: shadow,
        });
        expect(archetype.map((record) => record.objectId)).toEqual([chosen.trace.objectId]);
        expect(report.review).toHaveLength(2);
        expect(report.review.find((row) => row.signature === records[0]?.signature)).toEqual({
          signature: records[0]?.signature,
          pointId: "routine.close-call",
          repeats: 2,
          lowConfidence: 0,
          cantTell: 1,
          disagreements: 0,
        });
        expect(report.review.find((row) => row.signature === records[1]?.signature)).toEqual({
          signature: records[1]?.signature,
          pointId: "routine.close-call",
          repeats: 2,
          lowConfidence: 2,
          cantTell: 0,
          disagreements: 2,
        });
      });
    },
    210_000,
  );
});
