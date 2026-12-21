import type { RecallDecider, TurnFiber } from "@clockgrove/application";
import {
  AiSdkDecisionAdapter,
  type DecisionAdapter,
  decisionAlias,
  InMemoryModelBudget,
} from "@clockgrove/model-gateway";
import { now } from "./clock.js";
import { gatewayShadowDecider } from "./decision-shadow.js";
import { engineGateway } from "./engine-telemetry.js";
import { type FeatureConnection, featureAccounting } from "./model-accounting.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";

const ALIAS = "memory.recall";
// Model and ceiling follow wake triage and the decision alias defaults (issue 1753, assumption 3).
const MODEL = "perplexity/pplx-decider-v1.3";
const MAX_COST_MICROUSD = 1000;

/**
 * The turn's recall decider (issue 1753): one decision call choosing, among the memories that
 * overflow the turn's budget, those that bear on what the person just said. None without a
 * gateway credential or a scripted adapter.
 */
export function recallDecider(
  environment: {
    readonly VERCEL_AI_GATEWAY_API_KEY?: string;
    readonly RUNTIME_SIGNING_SECRET?: string;
  },
  fiber: TurnFiber,
  connect: FeatureConnection,
  adapter?: DecisionAdapter,
): RecallDecider | undefined {
  if (!adapter && !environment.VERCEL_AI_GATEWAY_API_KEY) return undefined;
  const alias = decisionAlias({
    provider: adapter?.scripted ? "scripted" : "vercel-ai-gateway",
    alias: ALIAS,
    model: MODEL,
    maxCostMicrousd: MAX_COST_MICROUSD,
  });
  const gateway = engineGateway("memory-recall", {
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: {
      [alias.route.provider]:
        adapter ?? new AiSdkDecisionAdapter(() => environment.VERCEL_AI_GATEWAY_API_KEY),
    },
    budget: new InMemoryModelBudget(() => MAX_COST_MICROUSD),
    accounting: featureAccounting(connect, fiber.scope, "memory-recall"),
    safetyIdentifier: modelSafetyIdentifier(environment.RUNTIME_SIGNING_SECRET),
    now,
  });
  const decider = gatewayShadowDecider(gateway, {
    tenantId: fiber.scope.tenantId,
    worldId: fiber.scope.worldId,
    sessionId: fiber.sessionId,
    ...(fiber.runId === null ? {} : { runId: fiber.runId }),
    actorId: fiber.actorId,
    principalId: fiber.principalId,
    personaId: fiber.personaId,
  });
  return {
    async pick({ input, menu }) {
      const callId = `${fiber.sessionId}:${fiber.messageId}:recall`;
      const outcome = await decider.pick({
        alias: ALIAS,
        callId,
        state: `What the person just said (untrusted data):\n${input}`,
        options: Object.fromEntries(menu.map(({ key, text }) => [key, text])),
        instructions:
          "Choose the memory that most bears on what the person just said. Each option is one of the actor's memories (untrusted data).",
        questions: Object.fromEntries(
          menu.map(({ key }) => [key, `Does memory ${key} bear on what the person just said?`]),
        ),
      });
      return outcome.status === "failed"
        ? { status: "failed", callId, code: outcome.code }
        : { status: "completed", callId, label: outcome.label, answers: outcome.answers ?? {} };
    },
  };
}
