import {
  type ConversationParticipant,
  JOURNAL_EVENT_REGISTRY,
  journalWakeTriage,
  judgeWake,
  MODERATION_POLICY_VERSION,
  SHADOW_USAGE_UNKNOWN,
  type ShadowDecider,
  type TurnFiber,
  type TurnInput,
  VerifiedJournal,
  type WakeTriagePolicy,
} from "@clockgrove/application";
import { type DeclaredWakeRoutine, decodeOpaqueId } from "@clockgrove/contracts";
import { compileSkillPolicy, evaluateCompiledPolicy } from "@clockgrove/kernel";
import {
  AiSdkDecisionAdapter,
  type DecisionAdapter,
  decisionAlias,
  decisionAliasThroughGateway,
  InMemoryModelBudget,
  z,
} from "@clockgrove/model-gateway";
import {
  type PostgreSqlClient,
  PostgreSqlJournal,
  PostgreSqlWakeTriage,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { now } from "./clock.js";
import { type DecisionRecorder, gatewayShadowDecider } from "./decision-shadow.js";
import { engineGateway } from "./engine-telemetry.js";
import { type FeatureConnection, featureAccounting } from "./model-accounting.js";
import { type ModelGatewayEnvironment, worldModelGateway } from "./model-gateway-choice.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";
import { policyWakeInputSets } from "./policy-wakes.js";

interface WakeTriageEnvironment extends ModelGatewayEnvironment {
  readonly RUNTIME_SIGNING_SECRET?: string;
}

/** The calendar day (YYYY-MM-DD) of an instant in an IANA time zone. */
export function wallClockDay(nowMs: number, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(nowMs);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}
export function wakeTriagePolicy(source: string | undefined): WakeTriagePolicy | undefined {
  if (source === undefined) return undefined;
  // Decisions for the opt-in pilot: 65% confidence, calibrated on logged fixture shadow data
  // (docs/protocols/shadow-calibration.md); $0.10 reserved per world/day and $0.001 per call. Model and ceiling follow issue 111 and the existing decision alias defaults.
  return z
    .object({
      policyVersion: z.string().regex(MODERATION_POLICY_VERSION).default("wake-triage@1"),
      modelAlias: z.string().min(1).default("wake.triage"),
      model: z.string().min(1).default("perplexity/pplx-decider-v1.3"),
      confidenceThreshold: z.number().int().min(0).max(10000).default(6500),
      dailyBudgetMicrousd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(100000),
      dailyBudgetZone: z
        .string()
        .default("UTC")
        .refine((zone) => {
          try {
            new Intl.DateTimeFormat("en-CA", { timeZone: zone });
            return true;
          } catch {
            return false;
          }
        }, "dailyBudgetZone must be an IANA time zone"),
      maxCostMicrousd: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(1000),
    })
    .strict()
    .parse(JSON.parse(source));
}
export function wakeTriageDecider(
  environment: WakeTriageEnvironment,
  policy: WakeTriagePolicy,
  fiber: TurnFiber,
  connect: FeatureConnection,
  adapter?: DecisionAdapter,
  recordDecision?: DecisionRecorder,
): ShadowDecider | undefined {
  const choice = worldModelGateway(environment);
  if (!adapter && !choice.key) return undefined;
  const alias = decisionAliasThroughGateway(
    decisionAlias({
      provider: adapter?.scripted ? "scripted" : "vercel-ai-gateway",
      alias: policy.modelAlias,
      model: policy.model,
      maxCostMicrousd: policy.maxCostMicrousd,
    }),
    choice.name,
  );
  const gateway = engineGateway("wake-triage", {
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: {
      [alias.route.provider]: adapter ?? new AiSdkDecisionAdapter(choice.credentials),
    },
    budget: new InMemoryModelBudget(() => policy.maxCostMicrousd),
    accounting: featureAccounting(connect, fiber.scope, "wake-triage"),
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
/** Only a single applicable governed declaration can be identified by the four-label judge. */
async function uniqueDeclaredWake(
  client: PostgreSqlClient,
  store: PostgreSqlWakeTriage,
  participant: ConversationParticipant,
  fiber: TurnFiber,
  availableCapabilities: (() => Promise<readonly string[] | undefined>) | undefined,
): Promise<DeclaredWakeRoutine | undefined> {
  if (!fiber.messageId.startsWith("activation:") || !availableCapabilities) return undefined;
  const sources = await store.declaredSources(participant, fiber);
  if (sources.length === 0 || sources.length > 16) return undefined;
  const capabilities = await availableCapabilities();
  if (!capabilities) return undefined;
  const compiledSources = sources.flatMap((source) => {
    const compiled = compileSkillPolicy({ ...source, state: "active" }, capabilities);
    return compiled.status === "compiled" && !compiled.artifact.decisionChoiceEventIds?.length
      ? [compiled]
      : [];
  });
  if (compiledSources.length === 0) return undefined;
  const { inputManifests, eligibleActions } = await policyWakeInputSets(
    client,
    participant,
    fiber,
    compiledSources.map((compiled) => compiled.artifact.inputs),
  );
  let selected: DeclaredWakeRoutine | undefined;
  for (const [index, compiled] of compiledSources.entries()) {
    const { artifact, artifactHash } = compiled;
    const inputManifest = inputManifests[index]!;
    const { outcome } = evaluateCompiledPolicy(compiled, inputManifest);
    if (outcome.status !== "proposed") continue;
    const { proposal, ruleIndex } = outcome;
    if (
      !eligibleActions.some(
        (action) =>
          action.kind === proposal.kind &&
          action.targetObjectId ===
            ("targetObjectId" in proposal ? proposal.targetObjectId : undefined),
      )
    )
      continue;
    if (selected) return undefined;
    selected = {
      source: artifact.source,
      artifactHash,
      ruleIndex,
      inputs: artifact.inputs,
      inputManifest,
      proposal,
      requiredCapabilities: artifact.requiredCapabilities,
    };
  }
  return selected;
}

export function wakeDayLength(policies: readonly unknown[]): bigint {
  const behavior = policies.find(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      "type" in value &&
      value.type === "clockgrove.world-behavior-policy",
  ) as { policy?: { environment?: { dayLengthMs: bigint } } } | undefined;
  return behavior?.policy?.environment?.dayLengthMs ?? 86400000n;
}

async function readDayLength(
  client: PostgreSqlClient,
  participant: ConversationParticipant,
  fiber: TurnFiber,
) {
  const installed = await new PostgreSqlWorldOwnerReader(client).installedResources(
    participant,
    fiber.scope,
    "policies",
  );
  return wakeDayLength(
    installed.resources
      .filter((resource) => resource.kind === "policies")
      .map((resource) => decodeResource(resource.content, resource.path)),
  );
}

export async function shadowActorWake(
  client: PostgreSqlClient,
  participant: ConversationParticipant,
  fiber: TurnFiber,
  input: TurnInput,
  policy: WakeTriagePolicy,
  decider: ShadowDecider | undefined,
  availableCapabilities?: () => Promise<readonly string[] | undefined>,
  loadedDayLength?: bigint,
): Promise<void> {
  const dayLengthMs = loadedDayLength ?? (await readDayLength(client, participant, fiber));
  const store = new PostgreSqlWakeTriage(client);
  const declared = await uniqueDeclaredWake(
    client,
    store,
    participant,
    fiber,
    availableCapabilities,
  );
  const reservation = await store.reserve(
    participant,
    fiber,
    policy,
    dayLengthMs,
    wallClockDay(now(), policy.dailyBudgetZone),
    input,
    declared,
  );
  const record =
    reservation.record ??
    (await judgeWake({
      policy,
      decider: reservation.existing ? undefined : decider,
      reserved: reservation.reserved === true,
      subject: {
        requestId: `${fiber.sessionId}:${fiber.messageId}`,
        objectId: fiber.actorId,
        sessionId: fiber.sessionId,
        messageId: fiber.messageId,
        reason: reservation.reason ?? "direct_message",
        simulationTime: reservation.simulationTime ?? "0",
        input: input.input,
        prompt: input.prompt,
        wakes: reservation.wakes ?? [],
        routines: reservation.routines ?? [],
        ...(reservation.inputSnapshot?.declaredRoutine
          ? { declaredRoutine: reservation.inputSnapshot.declaredRoutine }
          : {}),
      },
    }));
  const result =
    reservation.existing && reservation.record == null
      ? {
          ...record,
          suppressionCause: "interrupted-decision",
          costMicrousd: null,
          // The replaced owner may have reached the model: unknown, never zero.
          usage: SHADOW_USAGE_UNKNOWN,
          signature: `${record.signature}:interrupted`,
        }
      : record;
  // A completed retry reuses the journaled bytes. An interrupted reservation retains its original
  // inputs even if configurations changed or this owner assembled a different turn afterwards.
  const evidence =
    reservation.record ??
    (reservation.inputSnapshot ? { ...result, inputSnapshot: reservation.inputSnapshot } : result);
  const raw = new PostgreSqlJournal(client);
  await journalWakeTriage(
    new VerifiedJournal(raw, JOURNAL_EVENT_REGISTRY),
    {
      ...fiber.scope,
      partitionId: reservation.partitionId ?? "",
      streamId: reservation.streamId ?? "",
      authorization: {
        tenantId: decodeOpaqueId(participant.tenantId, "TenantId"),
        principalId: decodeOpaqueId(participant.principalId, "PrincipalId"),
        privacyCeiling: { version: 1, allowedCategories: ["operator_evidence"] },
      },
    },
    evidence,
    raw,
  );
  await store.finish(participant, fiber, evidence);
}
