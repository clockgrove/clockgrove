import type { ShadowDecider, TurnFiber } from "@clockgrove/application";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  type DecisionAdapter,
  productionAliases,
  type RouteAdapter,
} from "@clockgrove/model-gateway";
import { withTrace } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { recordBeliefChecks } from "../src/belief-check-shadow.js";
import { withConsolidationPorts } from "../src/consolidation.js";
import { graphExtractionGateway, graphExtractionRoute } from "../src/graph-extraction.js";
import { moderationShadowDecider, moderationShadowPolicy } from "../src/moderation-shadow.js";
import { policyShadowDecider } from "../src/policy-shadow.js";
import { qualifyDemo } from "../src/qualification-demo.js";
import { wakeTriageDecider, wakeTriagePolicy } from "../src/wake-triage.js";
import { trustedTestContext } from "./trusted-context.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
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

async function pick(decider: ShadowDecider | undefined, alias: string) {
  if (!decider) throw new Error("missing decision route");
  await decider.pick({
    alias,
    callId: "fixture-decision",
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
    attempts: [attempt(model, "vercel-ai-gateway/perplexity/pplx-decider-v1.2")],
  };
}

function attempt(routeModel: string, routeId: string) {
  return expect.objectContaining({
    provider: "vercel-ai-gateway",
    routeId,
    model: routeModel,
    responseModel: routeModel,
    outcome: "completed",
    latencyMs: expect.any(Number),
    inputTokens: 17,
    outputTokens: 5,
    costMicrousd: 28,
  });
}

const generated = {
  decision: "primary",
  attempts: [attempt("anthropic/claude-opus-5.5", "vercel-ai-gateway/claude-opus-5.5")],
};

it.skipIf(isNativeWorldOwnerChild())(
  "owns the feature gateways, PostgreSQL and workerd",
  () => runNativeWorldOwnerProcess(file, "fixture/reference"),
  60_000,
);

function journey(feature: string, invoke: (owner: NativeWorldOwner) => Promise<object[]>) {
  it.skipIf(!isNativeWorldOwnerChild())(
    `finds ${feature} calls by trace`,
    async () => {
      await withNativeWorldOwner(async (owner) => {
        const expected = await withTrace({ traceId }, () => invoke(owner));
        await owner.sql(`UPDATE clockgrove.world_memberships
        SET grants = array_append(grants, 'runtime:world-inspect'),
          privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'`);
        const result = await owner.request("/v1/runtime/model-calls/search", {
          version: 1,
          ...owner.scope,
          traceId,
        });
        expect(result.status).toBe(200);
        const { calls } = result.body as { calls: unknown[] };
        expect(calls).toHaveLength(expected.length);
        for (const entry of expected) {
          expect(calls).toContainEqual(
            expect.objectContaining({
              feature,
              traceId,
              commandId: null,
              tenantId: owner.scope.tenantId,
              worldId: owner.scope.worldId,
              costMicrousd: 28,
              ...entry,
            }),
          );
        }
        expect(JSON.stringify(calls)).not.toContain("private fixture state");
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
  await pick(policyShadowDecider(env, fiber(owner), owner.withSqlClient, adapter), "policy.shadow");
  return [{ ...turn, ...decision("policy.shadow") }];
});

journey("moderation-shadow", async (owner) => {
  const policy = moderationShadowPolicy(
    JSON.stringify({ modelAlias: "fixture.moderation", model }),
  )!;
  await pick(
    moderationShadowDecider(env, policy, fiber(owner), owner.withSqlClient, adapter),
    "fixture.moderation",
  );
  return [{ ...turn, ...decision("fixture.moderation") }];
});

journey("wake-triage", async (owner) => {
  const policy = wakeTriagePolicy(JSON.stringify({ model }))!;
  await pick(
    wakeTriageDecider(env, policy, fiber(owner), owner.withSqlClient, adapter),
    "wake.triage",
  );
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
    owner.withSqlClient,
    reply({ cause: "rain", disclosePrivateThoughts: false }),
  );
  return [{ ...generated, alias: "keeper.conversation", actorId: null }];
});

journey("graph-extraction", async (owner) => {
  const alias = productionAliases("fixture.graph", "unused")[0]!;
  const gateway = graphExtractionGateway(
    owner.withSqlClient,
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

journey("consolidation", async (owner) => {
  const scope = { ...owner.scope, actorId };
  const consolidationId = `consolidation:${"a".repeat(64)}`;
  await withConsolidationPorts(
    { ...env, CONSOLIDATION_MODEL: model },
    owner.withSqlClient,
    scope,
    adapter,
    async (ports) => {
      await pick(ports.decider, "consolidation-evidence");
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
      await ports.summarize!({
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
      });
    },
    reply({ sentences: [{ text: "It rained.", cites: ["event-1"] }] }),
  );
  return [
    { ...decision("consolidation-evidence"), callId: "fixture-decision" },
    { ...generated, alias: "consolidation.summary", actorId, callId: `${consolidationId}:summary` },
  ];
});

journey("belief-check-shadow", async (owner) => {
  const at = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events")) + 1n;
  const commandId = "belief-origin";
  const command = advanceCommand(owner.world, commandId, at, null);
  expect(
    (
      await owner.submit(command, {}, undefined, {
        traceparent: `00-${traceId}-1234567890abcdef-01`,
      })
    ).status,
  ).toBe(200);
  const { partitionId, streamId } = JSON.parse(
    await owner.sql(`SELECT json_build_object(
    'partitionId', partition_id, 'streamId', stream_id) FROM clockgrove.streams
    WHERE space_id='${owner.scope.spaceId}' ORDER BY stream_id LIMIT 1`),
  );
  const requestId = "c".repeat(64);
  await recordBeliefChecks(
    owner.withSqlClient,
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
    adapter,
  );
  return [{ ...decision("fixture.belief"), callId: requestId, commandId }];
});
