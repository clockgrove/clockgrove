import {
  type ArtifactStore,
  type ConversationParticipant,
  type ShadowDecider,
  type ShadowModelOutcome,
  type TurnFiber,
} from "@clockgrove/application";
import type { CompiledPolicyProposal } from "@clockgrove/contracts";
import { decodeOpaqueId } from "@clockgrove/contracts";
import type { DecisionTrace } from "@clockgrove/domain";
import {
  actionKey,
  beliefPolicyOf,
  consolidationPolicyOf,
  restoreNamedRandomState,
  scoreUtility,
  sha256Hex,
} from "@clockgrove/kernel";
import {
  AiSdkDecisionAdapter,
  type DecisionAdapter,
  decisionAlias,
  decisionAliasThroughGateway,
  InMemoryModelBudget,
} from "@clockgrove/model-gateway";
import {
  type PostgreSqlClient,
  PostgreSqlPolicyShadowRetirement,
  PostgreSqlRunRecorder,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { now } from "./clock.js";
import { type DecisionRecorder, gatewayShadowDecider } from "./decision-shadow.js";
import { engineGateway } from "./engine-telemetry.js";
import { type FeatureConnection, featureAccounting } from "./model-accounting.js";
import { type ModelGatewayEnvironment, worldModelGateway } from "./model-gateway-choice.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";
import type { PolicyWakeResult } from "./policy-wakes.js";
import type { RuntimeScope } from "./types.js";
import { wakeTriagePolicy } from "./wake-triage.js";
import { PostgreSqlCommandOwner } from "./world-commands.js";

export const POLICY_SHADOW_MODEL = "perplexity/pplx-decider-v1.2";

/** Shares the wake-triage cost limit; a missing credential disables calls. */
export function policyShadowDecider(
  environment: ModelGatewayEnvironment & { readonly RUNTIME_SIGNING_SECRET?: string },
  fiber: TurnFiber,
  connect: FeatureConnection,
  adapter?: DecisionAdapter,
  recordDecision?: DecisionRecorder,
): ShadowDecider | undefined {
  const choice = worldModelGateway(environment);
  if (!adapter && !choice.key) return undefined;
  const defaults = wakeTriagePolicy("{}")!;
  const alias = decisionAliasThroughGateway(
    decisionAlias({
      alias: "policy.shadow",
      model: POLICY_SHADOW_MODEL,
      maxCostMicrousd: defaults.maxCostMicrousd,
    }),
    choice.name,
  );
  const gateway = engineGateway("policy-shadow", {
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: {
      [alias.route.provider]: adapter ?? new AiSdkDecisionAdapter(choice.credentials),
    },
    budget: new InMemoryModelBudget(() => alias.maxCostMicrousd),
    accounting: featureAccounting(connect, fiber.scope, "policy-shadow"),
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

/** Stable activation-derived sampling makes retries choose the same cohort. */
export function samplePolicyShadow(evaluationId: string, rate: number): boolean {
  return (
    rate > 0 &&
    Number.parseInt(sha256Hex(new TextEncoder().encode(evaluationId)).slice(0, 8), 16) % 10000 <
      rate
  );
}

export interface PolicyShadowComparison {
  readonly evaluationId: string;
  readonly comparison: "agreeing" | "disagreeing" | "failed";
  readonly state: string;
  readonly options: Readonly<Record<string, string>>;
  readonly outcome: ShadowModelOutcome | null;
  readonly failureReason?: "policy-action-not-offered";
}

/** Compare an independent fresh choice; this module has no command submission port. */
export async function comparePolicyShadow(
  evaluationId: string,
  proposal: CompiledPolicyProposal,
  trace: DecisionTrace,
  decider: ShadowDecider | undefined,
): Promise<PolicyShadowComparison> {
  const candidates = trace.candidates
    .filter((candidate) => candidate.excludedReason === undefined)
    .sort((left, right) =>
      actionKey(left) < actionKey(right) ? -1 : actionKey(left) > actionKey(right) ? 1 : 0,
    );
  const options = Object.fromEntries(
    candidates.map((candidate) => [actionKey(candidate), actionKey(candidate)]),
  );
  const state = JSON.stringify(
    candidates.map((candidate) => ({
      action: actionKey(candidate),
      features: Object.fromEntries(
        Object.entries(candidate.features).map(([name, value]) => [name, value.toString()]),
      ),
    })),
  );
  let outcome: ShadowModelOutcome | null = null;
  try {
    outcome =
      (await decider?.pick({
        alias: "policy.shadow",
        promptVersion: "policy-shadow@1",
        callId: `${evaluationId}:shadow`,
        state,
        options,
        instructions:
          "Choose the best valid action from the actor features. The policy choice and utility ranking are withheld.",
      })) ?? null;
  } catch {
    // A provider failure cannot change the deterministic action.
  }
  const expected = `${proposal.kind}:${"targetObjectId" in proposal ? proposal.targetObjectId : ""}`;
  const evidence = { evaluationId, state, options, outcome };
  // Keep the independent answer and its usage even when the model could not choose the proposal.
  if (outcome?.status === "completed" && !Object.hasOwn(options, expected)) {
    return { ...evidence, comparison: "failed", failureReason: "policy-action-not-offered" };
  }
  return {
    ...evidence,
    comparison:
      outcome?.status !== "completed"
        ? "failed"
        : outcome.label === expected
          ? "agreeing"
          : "disagreeing",
  };
}

/** Called only inside the turn's lease-fenced policy submission, before the physical commit. */
export async function shadowPolicyWake(
  client: PostgreSqlClient,
  artifacts: ArtifactStore,
  participant: ConversationParticipant,
  fiber: TurnFiber,
  result: PolicyWakeResult,
  model: string,
  decider: ShadowDecider | undefined,
): Promise<void> {
  if (fiber.runId === null || result.evaluation.outcome.status !== "evaluated") return;
  const reader = new PostgreSqlWorldOwnerReader(client);
  const installed = await reader.installedResources(participant, fiber.scope);
  const resources = installed.resources
    .filter((resource) => resource.kind === "policies")
    .map((resource) => ({
      id: resource.id,
      version: resource.version,
      value: decodeResource(resource.content, resource.path),
    }));
  if (!samplePolicyShadow(result.evaluationId, beliefPolicyOf(resources).policyShadowSampleBp ?? 0))
    return;
  const route = await reader.route(participant, fiber.scope);
  const locator = {
    ...fiber.scope,
    partitionId: route.partitionId,
    artifactId: decodeOpaqueId(`${result.evaluationId}:shadow`, "ArtifactId"),
  };
  const recorder = new PostgreSqlRunRecorder(client);
  const step = await recorder.claimPolicyShadow(
    participant,
    locator,
    fiber.sessionId,
    fiber.runId,
    result.evaluationId,
    model,
  );
  const retire = () =>
    new PostgreSqlPolicyShadowRetirement(client).retireIfDisagreeing(
      { ...fiber.scope, actorId: decodeOpaqueId(fiber.actorId, "ObjectId") },
      result.evaluation.binding.bindingId,
      consolidationPolicyOf(resources).distillationDisagreementCeilingBp,
    );
  if (step === undefined) {
    await retire();
    return;
  }
  let comparison: PolicyShadowComparison;
  try {
    const stored = await reader.hydrate(participant, fiber.scope);
    // A recovery never asks a model to compare against post-commit or otherwise newer state.
    if (stored.revision !== result.revision) throw new Error("shadow input revision unavailable");
    const actor = stored.document.state.entities.find(
      (entity) => entity.objectId === fiber.actorId,
    );
    if (actor === undefined) throw new Error("shadow actor unavailable");
    const pack = await new PostgreSqlCommandOwner(client).behavior(
      participant,
      fiber.scope as RuntimeScope,
    );
    const trace = scoreUtility(
      stored.document.state,
      actor,
      stored.document.state.simulationTime,
      pack.policy,
      fiber.messageId,
      undefined,
      restoreNamedRandomState(stored.document.randomState),
    ).trace;
    comparison = await comparePolicyShadow(
      result.evaluationId,
      result.evaluation.outcome.proposal,
      trace,
      decider,
    );
  } catch {
    comparison = {
      evaluationId: result.evaluationId,
      comparison: "failed",
      state: "",
      options: {},
      outcome: null,
    };
  }
  const usage = comparison.outcome?.usage;
  await recorder.finishPolicyShadow(
    artifacts,
    participant,
    locator,
    fiber.sessionId,
    fiber.runId,
    result.evaluationId,
    step,
    comparison.comparison,
    comparison,
    {
      inputTokens: usage?.inputTokens ?? (decider === undefined ? 0 : null),
      outputTokens: usage?.outputTokens ?? (decider === undefined ? 0 : null),
      costMicrousd: comparison.outcome?.costMicrousd ?? (decider === undefined ? 0 : null),
      calls: usage?.calls ?? (decider === undefined ? 0 : null),
    },
  );
  await retire();
}
