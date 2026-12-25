import {
  type LateChoices,
  liveUtilityRun,
  type ShadowDecider,
  type WorldCommandPorts,
} from "@clockgrove/application";
import type {
  DecisionOutcome,
  DecisionRequest,
  ModelAttribution,
  ModelGateway,
} from "@clockgrove/model-gateway";
import {
  AiSdkDecisionAdapter,
  aliasesThroughGateway,
  type DecisionAdapter,
  decisionAlias,
  InMemoryModelBudget,
} from "@clockgrove/model-gateway";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { type ActorModelKeys, actorModelConfiguration } from "./actor-model.js";
import { now } from "./clock.js";
import { engineGateway } from "./engine-telemetry.js";
import { type FeatureConnection, featureAccounting } from "./model-accounting.js";
import { worldModelGateway } from "./model-gateway-choice.js";
import { featureCallId, modelTrace } from "./traced-model-gateway.js";
import { type AdmissionAnswer, admittedShadowDecider } from "./usage-admission.js";

export type DecisionRecorder = (
  request: DecisionRequest,
  outcome: DecisionOutcome,
  artifactId: string,
) => Promise<void>;

// A recorder outage must not turn a qualifying judgement or refusal into a decider error.
export async function recordDecisionEvidence(
  write: DecisionRecorder,
  request: DecisionRequest,
  outcome: DecisionOutcome,
  artifactId = `decision:${crypto.randomUUID()}`,
): Promise<void> {
  try {
    await write(request, outcome, artifactId);
  } catch {
    console.warn(JSON.stringify({ event: "decision-evidence-failed" }));
  }
}

/**
 * Adapts the ModelGateway `decide` port to the application's shadow decider. Every call is
 * recorded by the gateway (model, latency, cost, label, confidence); this adapter forwards those
 * numbers into the journaled shadow record, with the reservation an unknown cost is charged at. A
 * gateway refusal is a `failed` outcome, never a throw, so the physical decision never depends on
 * the model; a budget refusal keeps its `budget_exceeded` code and is recorded as over budget.
 */
export function gatewayShadowDecider(
  gateway: Pick<ModelGateway, "decide">,
  attribution: Extract<ModelAttribution, { readonly actorId: string }>,
  recordDecision?: DecisionRecorder,
  trace = modelTrace,
): ShadowDecider {
  return {
    async pick(request) {
      const decision: DecisionRequest = {
        alias: request.alias,
        ...(request.promptVersion === undefined ? {} : { promptVersion: request.promptVersion }),
        callId: featureCallId(request.callId),
        attribution: { ...attribution, ...trace() },
        state: request.state,
        question: {
          type: "choice",
          options: request.options,
          instructions: request.instructions,
        },
        ...(request.questions === undefined
          ? {}
          : {
              questions: Object.fromEntries(
                Object.entries(request.questions).map(([name, instructions]) => [
                  name,
                  { type: "boolean" as const, instructions },
                ]),
              ),
            }),
        ...(request.maxOutputTokens === undefined
          ? {}
          : { maxOutputTokens: request.maxOutputTokens }),
        ...(request.maxInputBytes === undefined ? {} : { maxInputBytes: request.maxInputBytes }),
      };
      const outcome = await gateway.decide(decision);
      if (recordDecision && request.withholdEvidence !== true)
        await recordDecisionEvidence(recordDecision, decision, outcome);
      const { record } = outcome;
      const accounting = {
        model: record.model,
        latencyMs: record.latencyMs,
        costMicrousd: record.costMicrousd,
        reservedMicrousd: record.reservedMicrousd,
        usage: {
          calls: record.providerCalled ? (1 as const) : (0 as const),
          inputTokens: record.inputTokens,
          outputTokens: record.outputTokens,
        },
      };
      if (outcome.status === "failed")
        return {
          status: "failed",
          code: outcome.code,
          ...(outcome.invalidChoice ? { invalidChoice: true } : {}),
          ...accounting,
        };
      return {
        status: "completed",
        label: outcome.value.label,
        confidence: outcome.value.confidence,
        ...(outcome.answers === undefined
          ? {}
          : {
              answers: Object.fromEntries(
                Object.entries(outcome.answers).map(([name, answer]) => [
                  name,
                  answer.label === "true",
                ]),
              ),
            }),
        ...accounting,
      };
    },
  };
}

type UtilityScope = Parameters<typeof featureAccounting>[1];
export interface UtilityDriver {
  (
    scope: UtilityScope,
    admit: () => Promise<AdmissionAnswer>,
  ): NonNullable<WorldCommandPorts["utilityRun"]>;
  /** The run for a world whose time moves with play; `admit` gets a connection of its own. */
  late?(
    scope: UtilityScope,
    admit: (client: PostgreSqlClient) => Promise<AdmissionAnswer>,
  ): NonNullable<WorldCommandPorts["lateUtilityRun"]>;
}

/** A pack may name a configured Decisions route, never a provider or a credential. */
export function utilityDriver(
  keys: ActorModelKeys,
  connect: FeatureConnection,
  adapter?: DecisionAdapter,
  /** Holds the answers no step may wait for, where time moves with play. */
  choices?: LateChoices,
): UtilityDriver | undefined {
  const choice = worldModelGateway(keys);
  if (!choice.key && !adapter) return undefined;
  const driver: UtilityDriver = (scope, admit) => (policy) => {
    if (!policy.decisionPoints) return undefined;
    let configured: ReturnType<typeof actorModelConfiguration>;
    try {
      configured = actorModelConfiguration(keys.WORLD_MODEL_CONFIG);
    } catch {
      return undefined;
    }
    return liveUtilityRun(policy, (subject, remaining) => {
      const name = policy.decisionPoints?.points.find(
        (p) => p.id === subject.record.pointId,
      )?.modelAlias;
      const route = aliasesThroughGateway(configured.aliases, choice.name).find(
        (entry) => entry.alias === name,
      )?.routes[0];
      if (!name || route?.provider !== choice.provider || route.credential !== choice.credential)
        return undefined;
      const alias = decisionAlias({
        provider: choice.provider,
        alias: name,
        model: route.model,
        priceUsdPerMTok: route.priceUsdPerMTok,
        ...(route.baseURL ? { baseURL: route.baseURL } : {}),
      });
      const gateway = engineGateway("utility", {
        aliases: [],
        adapters: {},
        decisionAliases: [alias],
        decisionAdapters: {
          [choice.provider]: adapter ?? new AiSdkDecisionAdapter(choice.credentials),
        },
        budget: new InMemoryModelBudget(() => remaining),
        accounting: featureAccounting(connect, scope, "utility"),
        now,
      });
      return admittedShadowDecider(
        gatewayShadowDecider(gateway, {
          tenantId: scope.tenantId,
          worldId: scope.worldId,
          actorId: subject.record.actorId,
          commandId: subject.commandId,
        }),
        admit,
      );
    });
  };
  if (choices)
    // The step's own connection is gone, or in another transaction, by the time a late call asks.
    driver.late = (scope, admit) => (policy, step) => {
      const ask = driver(scope, async () => {
        let answer: AdmissionAnswer = { admitted: false, cause: "admission_unavailable" };
        await connect(async (client) => {
          answer = await admit(client);
        });
        return answer;
      })(policy);
      return ask && choices.pick(ask, step);
    };
  return driver;
}
