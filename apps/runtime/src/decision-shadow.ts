import {
  type LateChoices,
  liveUtilityRun,
  type ShadowDecider,
  type TurnFiber,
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
  decisionAliasThroughGateway,
  InMemoryModelBudget,
} from "@clockgrove/model-gateway";
import { type ActorModelKeys, actorModelConfiguration } from "./actor-model.js";
import { now } from "./clock.js";
import { engineGateway } from "./engine-telemetry.js";
import { type FeatureConnection, featureAccounting } from "./model-accounting.js";
import { type ModelGatewayEnvironment, worldModelGateway } from "./model-gateway-choice.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";
import { holdSpaceCall } from "./space-spend.js";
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
        ...(request.questions === undefined && request.choices === undefined
          ? {}
          : {
              questions: Object.fromEntries([
                ...Object.entries(request.questions ?? {}).map(
                  ([name, instructions]) =>
                    [name, { type: "boolean" as const, instructions }] as const,
                ),
                ...Object.entries(request.choices ?? {}).map(
                  ([name, choice]) => [name, { type: "choice" as const, ...choice }] as const,
                ),
              ]),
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
        ...(request.questions === undefined
          ? {}
          : {
              answers: Object.fromEntries(
                Object.keys(request.questions).map((name) => [
                  name,
                  outcome.answers?.[name]?.label === "true",
                ]),
              ),
            }),
        ...(request.choices === undefined
          ? {}
          : {
              choices: Object.fromEntries(
                Object.keys(request.choices).flatMap((name) => {
                  const label = outcome.answers?.[name]?.label;
                  return label === undefined ? [] : [[name, label] as const];
                }),
              ),
            }),
        ...accounting,
      };
    },
  };
}

/**
 * A decider for one turn, on the world's gateway and attributed to the person the turn answers;
 * undefined without the gateway's key. Each call is accounted under `feature`.
 */
export function turnDecider(
  environment: ModelGatewayEnvironment & { readonly RUNTIME_SIGNING_SECRET?: string },
  feature: "crisis-referral" | "moderation-shadow" | "reply-judge" | "stance-hearing",
  policy: Omit<Parameters<typeof decisionAlias>[0], "alias" | "provider"> & {
    readonly modelAlias: string;
    readonly maxCostMicrousd: number;
  },
  fiber: TurnFiber,
  connect: FeatureConnection,
  adapter?: DecisionAdapter,
  recordDecision?: DecisionRecorder,
): ShadowDecider | undefined {
  const choice = worldModelGateway(environment);
  if (!adapter && !choice.key) return undefined;
  const { modelAlias, ...bounds } = policy;
  const alias = decisionAliasThroughGateway(
    decisionAlias({ alias: modelAlias, ...bounds }),
    choice.name,
  );
  const gateway = engineGateway(feature, {
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: {
      [alias.route.provider]:
        adapter ??
        new AiSdkDecisionAdapter(choice.credentials, undefined, {
          cappedChat: feature === "crisis-referral",
        }),
    },
    budget: new InMemoryModelBudget(() => policy.maxCostMicrousd),
    accounting: featureAccounting(connect, fiber.scope, feature),
    safetyIdentifier: modelSafetyIdentifier(environment.RUNTIME_SIGNING_SECRET),
    now,
  });
  return gatewayShadowDecider(
    gateway,
    {
      tenantId: fiber.scope.tenantId,
      worldId: fiber.scope.worldId,
      sessionId: fiber.sessionId,
      ...(fiber.runId === null ? {} : { runId: fiber.runId }),
      actorId: fiber.actorId,
      principalId: fiber.principalId,
      personaId: fiber.personaId,
    },
    recordDecision,
  );
}

type UtilityScope = Parameters<typeof featureAccounting>[1];
export interface UtilityDriver {
  /** Holds one choice of the world's own, on a connection that outlives the step that asked. */
  admit(scope: UtilityScope): Promise<AdmissionAnswer>;
  character?(
    scope: UtilityScope,
    admit: () => Promise<AdmissionAnswer>,
  ): NonNullable<WorldCommandPorts["characterModel"]>;
  (
    scope: UtilityScope,
    admit: () => Promise<AdmissionAnswer>,
  ): NonNullable<WorldCommandPorts["utilityRun"]>;
  /** The run for a world whose time moves with play. */
  late?(
    scope: UtilityScope,
    admit: () => Promise<AdmissionAnswer>,
  ): NonNullable<WorldCommandPorts["lateUtilityRun"]>;
}

/** A pack may name a configured Decisions route, never a provider or a credential. */
export function utilityDriver(
  keys: ActorModelKeys & { readonly USAGE_WEBHOOK_SECRET?: string },
  connect: FeatureConnection,
  adapter?: DecisionAdapter,
  /** Holds the answers no step may wait for, where time moves with play. */
  choices?: LateChoices,
): UtilityDriver | undefined {
  const choice = worldModelGateway(keys);
  if (!choice.key && !adapter) return undefined;
  let configured: ReturnType<typeof actorModelConfiguration> | undefined;
  function configuration() {
    try {
      return (configured ??= actorModelConfiguration(keys.WORLD_MODEL_CONFIG));
    } catch {
      return undefined;
    }
  }
  const character: NonNullable<UtilityDriver["character"]> =
    (scope, admit) => (actorId, commandId, name, remaining) => {
      const config = configuration();
      if (!config) return undefined;
      const route = aliasesThroughGateway(config.aliases, choice.name).find(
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
          actorId,
          commandId,
        }),
        admit,
      );
    };
  const driver = ((scope, admit) => (policy) => {
    if (!policy.decisionPoints || !configuration()) return undefined;
    const select = character(scope, admit);
    return liveUtilityRun(policy, (subject, remaining) => {
      const name = policy.decisionPoints?.points.find(
        (p) => p.id === subject.record.pointId,
      )?.modelAlias;
      return name ? select(subject.record.actorId, subject.commandId, name, remaining) : undefined;
    });
  }) as UtilityDriver;
  driver.admit = (scope) =>
    holdSpaceCall({
      connect,
      scope,
      source: "character_choice",
      usageSecret: keys.USAGE_WEBHOOK_SECRET,
    });
  driver.character = character;
  if (choices)
    driver.late = (scope, admit) => (policy, step) => {
      const ask = driver(scope, admit)(policy);
      return ask && choices.pick(ask, step);
    };
  return driver;
}
