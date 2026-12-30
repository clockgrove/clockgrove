// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 11.1
// test-claim: Audited search shows every background feature call with trace, cost and outcome,
//   including an autonomous consolidation refusal.
import type { ShadowDecider, TurnFiber } from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { sha256Hex } from "@clockgrove/kernel";
import {
  type DecisionAdapter,
  productionAliases,
  type RouteAdapter,
  ScriptedDecider,
} from "@clockgrove/model-gateway";
import { withTrace } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { recordBeliefChecks } from "../src/belief-check-shadow.js";
import { composePrivateArtifactStore } from "../src/cloudflare-entry.js";
import { withConsolidationPorts } from "../src/consolidation.js";
import { graphExtractionGateway, graphExtractionRoute } from "../src/graph-extraction.js";
import { shadowAccountingConnection } from "../src/model-accounting.js";
import { moderationShadowDecider, moderationShadowPolicy } from "../src/moderation-shadow.js";
import { policyShadowDecider } from "../src/policy-shadow.js";
import { qualifyDemo } from "../src/qualification-demo.js";
import { wakeTriageDecider, wakeTriagePolicy } from "../src/wake-triage.js";
import { trustedTestContext } from "./trusted-context.js";
import { advanceCommand, withClient } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  NATIVE_ARTIFACT_KEYRING,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/feature-model-calls.journey.postgres.test.ts";
const traceId = "fedcba98765432100123456789abcdef";
const actorId = "fixture.keeper";
const env = { RUNTIME_SIGNING_SECRET: "fixture-signing" };
const model = "perplexity/pplx-decider-v1.2";
const usage = { inputTokens: 17, outputTokens: 5, reportedCostUsd: 0.000028 };
const adapter: DecisionAdapter = {
  async decide(call) {
    return {
      ...usage,
      responseModel: call.route.model,
      answer: { type: "choice", label: "supports", confidence: 0.9 },
      answers: { novel: { type: "boolean", label: "false", confidence: 0.9 } },
    };
  },
};

function reply(value: unknown): RouteAdapter {
  return {
    async *stream(call) {
      yield { kind: "text", text: JSON.stringify(value) };
      yield { kind: "finish", finishReason: "stop", ...usage, responseModel: call.route.model };
    },
  };
}

async function pick(
  decider: ShadowDecider | undefined,
  alias: string,
  callId = "fixture-decision",
) {
  if (!decider) throw new Error("missing decision route");
  return decider.pick({
    alias,
    callId,
    state: "private fixture state",
    options: { supports: "supports", contradicts: "contradicts" },
    instructions: "Classify the evidence.",
  });
}

function decision(alias: string) {
  return {
    alias,
    actorId,
    decision: "completed",
    label: "supports",
    confidence: 0.9,
    providerCalled: true,
    costMicrousd: 28,
    attempts: [attempt(model, "vercel-ai-gateway/perplexity/pplx-decider-v1.2", 28)],
  };
}

function attempt(routeModel: string, routeId: string, costMicrousd: number) {
  return expect.objectContaining({
    provider: "vercel-ai-gateway",
    routeId,
    model: routeModel,
    responseModel: routeModel,
    outcome: "completed",
    latencyMs: expect.any(Number),
    inputTokens: 17,
    outputTokens: 5,
    costMicrousd,
  });
}

const generated = {
  decision: "primary",
  costMicrousd: 168,
  attempts: [attempt("anthropic/claude-opus-5.5", "vercel-ai-gateway/claude-opus-5.5", 168)],
};

it.skipIf(isNativeWorldOwnerChild())(
  "owns the feature gateways, PostgreSQL and workerd",
  () => runNativeWorldOwnerProcess(file, "fixture/reference"),
  60_000,
);

function runtime({ fixture }: NativeWorldOwner): NativeWorldOwner["withSqlClient"] {
  return (operation) => withClient(fixture.environment, operation, fixture.database);
}

function journey(feature: string, invoke: (owner: NativeWorldOwner) => Promise<object[]>) {
  it.skipIf(!isNativeWorldOwnerChild())(
    `finds ${feature} calls through operator search`,
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const consolidation = feature === "consolidation";
        const expected = await withTrace({ traceId }, () => invoke(owner));
        await owner.sql(`UPDATE clockgrove.world_memberships
        SET grants = array_append(grants, 'runtime:world-inspect'),
          privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'`);
        const result = await owner.request("/v1/runtime/model-calls/search", {
          version: 1,
          ...owner.scope,
          ...(consolidation ? {} : { traceId }),
        });
        expect(result.status).toBe(200);
        const { calls } = result.body as { calls: { traceId: string }[] };
        expect(calls).toHaveLength(expected.length);
        if (consolidation)
          expect(new Set([traceId, ...calls.map((call) => call.traceId)]).size).toBe(3);
        for (const entry of expected) {
          expect(calls).toContainEqual(
            expect.objectContaining({
              feature,
              traceId: consolidation ? expect.stringMatching(/^(?!0{32}$)[a-f0-9]{32}$/u) : traceId,
              commandId: null,
              tenantId: owner.scope.tenantId,
              worldId: owner.scope.worldId,
              ...entry,
            }),
          );
        }
        expect(JSON.stringify(calls)).not.toContain("private fixture state");
        if (feature === "qualification-demo") {
          await owner.sql(`INSERT INTO clockgrove.world_memberships
        (tenant_id, world_id, timeline_id, space_id, principal_id, membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
        SELECT p.tenant_id,p.world_id,p.timeline_id,p.space_id,m.principal_id,'costs:'||p.space_id,
          m.persona_id,m.roles,m.grants,m.privacy_ceiling,now()
        FROM clockgrove.timeline_partitions p JOIN clockgrove.world_memberships m USING(tenant_id,world_id,timeline_id)
        WHERE m.principal_id='principal-runtime' ON CONFLICT DO NOTHING`);
          const costs = await owner.request("/v1/runtime/model-costs/query", {
            version: 1,
            ...owner.scope,
            fromMs: 0,
            toMs: Date.now() + 1,
            groupBy: "world",
          });
          const total = {
            knownCostMicrousd: 168,
            calls: 1,
            unknownCalls: 0,
            lowerBound: false,
            inputTokens: 17,
            outputTokens: 5,
          };
          expect(costs.body).toMatchObject({
            total,
            byActor: [{ actorId: null, ...total }],
            byFeature: [{ feature, ...total }],
          });
        }
      });
    },
    60_000,
  );
}

function fiber(owner: NativeWorldOwner): TurnFiber {
  return {
    scope: decodeBrowserScope(owner.scope),
    actorId,
    sessionId: "fixture-session",
    runId: "fixture-run",
    principalId: "principal-runtime",
    personaId: decodeOpaqueId("fixture-persona", "WorldPersonaId"),
    messageId: "fixture-message",
    phase: "model_running",
    attempt: 1,
    leaseEpoch: 1,
    inputArtifactId: "fixture-input",
    replyArtifactId: null,
    proposalArtifactId: null,
    inputRevision: null,
    outcomeCode: null,
  };
}

const turn = { callId: "fixture-decision", sessionId: "fixture-session", runId: "fixture-run" };

journey("policy-shadow", async (owner) => {
  await pick(policyShadowDecider(env, fiber(owner), runtime(owner), adapter), "policy.shadow");
  return [{ ...turn, ...decision("policy.shadow") }];
});

journey("moderation-shadow", async (owner) => {
  const policy = moderationShadowPolicy(
    JSON.stringify({ modelAlias: "fixture.moderation", model }),
  )!;
  const subject = { ...fiber(owner), messageId: "é".repeat(512) };
  const id = `moderation:${subject.sessionId}:${subject.messageId}`;
  const release = Promise.withResolvers<void>();
  const pending: Promise<void>[] = [];
  let writes = 0;
  const connect = shadowAccountingConnection(
    async (operation) => {
      const attempt = ++writes;
      await release.promise;
      await runtime(owner)(operation);
      if (attempt === 2) throw new Error("lost commit acknowledgement");
    },
    (work) => pending.push(work),
  );
  const decide = (provider: DecisionAdapter, callId: string) =>
    pick(
      moderationShadowDecider(env, policy, subject, connect, provider),
      "fixture.moderation",
      callId,
    );
  expect(await decide(adapter, id)).toMatchObject({ status: "completed", label: "supports" });
  const refusal = new ScriptedDecider({ [`vercel-ai-gateway/${model}`]: [{ kind: "refusal" }] });
  expect(await decide(refusal, "refusal")).toMatchObject({ status: "failed", code: "refused" });
  release.resolve();
  await Promise.all(pending);
  expect(writes).toBe(3);
  return [
    {
      ...turn,
      ...decision("fixture.moderation"),
      callId: `sha256:${sha256Hex(new TextEncoder().encode(id))}`,
    },
    { ...turn, callId: "refusal", decision: "refused", providerCalled: true },
  ];
});

journey("wake-triage", async (owner) => {
  const policy = wakeTriagePolicy(JSON.stringify({ model }))!;
  await pick(wakeTriageDecider(env, policy, fiber(owner), runtime(owner), adapter), "wake.triage");
  return [{ ...turn, ...decision("wake.triage") }];
});

journey("qualification-demo", async (owner) => {
  const scope = decodeBrowserScope(owner.scope);
  const context = constructTrustedExecutionContext({
    ...trustedTestContext(),
    ...scope,
    worldMembershipId: decodeOpaqueId("fixture-membership", "WorldMembershipId"),
  });
  await qualifyDemo(
    { scope, context },
    env,
    runtime(owner),
    reply({ cause: "rain", disclosePrivateThoughts: false }),
  );
  return [{ ...generated, alias: "keeper.conversation", actorId: null }];
});

journey("graph-extraction", async (owner) => {
  const alias = productionAliases("fixture.graph", "unused")[0]!;
  const gateway = graphExtractionGateway(
    runtime(owner),
    decodeBrowserScope(owner.scope),
    { alias: { ...alias, routes: [alias.routes[0]!] }, budgetMicrousd: 5_000_000 },
    undefined,
    env.RUNTIME_SIGNING_SECRET,
    reply([]),
  );
  const extract = graphExtractionRoute({
    gateway,
    alias: "fixture.graph",
    callId: "fixture-extract",
    attribution: { ...owner.scope, actorId },
  });
  await extract({ sourceHash: "a".repeat(64), pages: [{ text: "private fixture state" }] });
  return [{ ...generated, alias: "fixture.graph", callId: "fixture-extract", actorId }];
});

async function submitOrigin(owner: NativeWorldOwner, commandId: string) {
  const at = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events")) + 1n;
  const command = advanceCommand(owner.world, commandId, at, null);
  expect(
    (
      await owner.submit(command, {}, undefined, {
        traceparent: `00-${traceId}-1234567890abcdef-01`,
      })
    ).status,
  ).toBe(200);
  return at;
}

journey("consolidation", async (owner) => {
  const commandId = "consolidation-origin";
  await submitOrigin(owner, commandId);
  const scope = { ...owner.scope, actorId };
  const consolidationId = `consolidation:${"a".repeat(64)}`;
  await withConsolidationPorts(
    { ...env, CONSOLIDATION_MODEL: model },
    runtime(owner),
    scope,
    adapter,
    async (ports) => {
      await pick(ports.decider, "consolidation-evidence");
      await withTrace({ traceId, commandId }, () =>
        pick(ports.decider, "consolidation-evidence", "command-decision"),
      );
      const manifest = {
        ...scope,
        schemaVersion: 1 as const,
        consolidationId,
        slot: 1,
        policyVersion: "fixture@1",
        beliefPolicyVersion: "belief@1",
        modelVersion: model,
        items: [],
      };
      await expect(
        ports.summarize!({
          manifest,
          sources: new Map(),
          job: {
            ...manifest,
            simulationTime: 1,
            reservedMicrousd: 16000,
            state: "manifested",
            failedStep: null,
            reason: null,
            manifest,
            manifestHash: null,
            decisions: null,
            proposals: null,
            proposalsHash: null,
            committedEventIds: null,
          },
        }),
      ).rejects.toThrow("summary model failed: budget_exceeded");
    },
    reply({ sentences: [{ text: "It rained.", cites: ["event-1"] }] }),
  );
  return [
    { ...decision("consolidation-evidence"), callId: "fixture-decision" },
    { ...decision("consolidation-evidence"), callId: "command-decision", traceId, commandId },
    {
      decision: "budget_refused",
      costMicrousd: 0,
      reservedMicrousd: 0,
      attempts: [],
      alias: "consolidation.summary",
      actorId,
      callId: `${consolidationId}:summary`,
    },
  ];
});

journey("belief-check-shadow", async (owner) => {
  const commandId = "belief-origin";
  const at = await submitOrigin(owner, commandId);
  const { partitionId, streamId } = JSON.parse(
    await owner.sql(`SELECT json_build_object(
    'partitionId', partition_id, 'streamId', stream_id) FROM clockgrove.streams
    WHERE space_id='${owner.scope.spaceId}' ORDER BY stream_id LIMIT 1`),
  );
  const requestId = "c".repeat(64);
  await recordBeliefChecks(
    runtime(owner),
    {
      ...env,
      BELIEF_CHECK_SHADOW_CONFIG: JSON.stringify({
        model,
        modelAlias: "fixture.belief",
        policyVersion: "fixture-v1",
        confidenceThreshold: 6500,
        maxCalls: 1,
        maxCostMicrousd: 100,
        maxBatchMicrousd: 100,
      }),
    },
    { ...owner.scope, partitionId, streamId },
    [
      {
        requestId,
        commandId,
        objectId: actorId,
        simulationTime: String(at),
        features: {
          relation: "relieves-hunger",
          sourceEventType: "FoodConsumed",
          resourceKind: "food",
          quantityAfter: 1,
          previousEvidence: "supports",
        },
        baseline: { choice: "supports", novel: false },
      },
    ],
    (client) => composePrivateArtifactStore({ ARTIFACT_KEYRING: NATIVE_ARTIFACT_KEYRING }, client),
    adapter,
  );
  return [{ ...decision("fixture.belief"), callId: requestId, commandId }];
});
