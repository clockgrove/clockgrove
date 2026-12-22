import {
  type ActorReplyShadowRecord,
  type ConversationParticipant,
  JOURNAL_EVENT_REGISTRY,
  journalModerationShadow,
  judgeActorReply,
  judgeModeration,
  MODERATION_POLICY_VERSION,
  type ModerationCaseThresholds,
  type ModerationShadowPolicy,
  type ModerationShadowRecord,
  moderationCaseEvidence,
  moderationCaseKinds,
  type ShadowDecider,
  type TurnFiber,
  type TurnInput,
  VerifiedJournal,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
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
  PostgreSqlModerationCases,
  PostgreSqlModerationShadow,
} from "@clockgrove/persistence";
import { now } from "./clock.js";
import { type DecisionRecorder, gatewayShadowDecider } from "./decision-shadow.js";
import { engineGateway } from "./engine-telemetry.js";
import { type FeatureConnection, featureAccounting } from "./model-accounting.js";
import { type ModelGatewayEnvironment, worldModelGateway } from "./model-gateway-choice.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";

export function moderationShadowPolicy(
  source: string | undefined,
  defaultVersion = "moderation-shadow@3",
): ModerationShadowPolicy | undefined {
  // Empty is how a deploy states that no judge is configured, so a kept earlier binding is cleared.
  if (source === undefined || source === "") return undefined;
  // Opt-in defaults: the 65% threshold calibrated on logged fixture shadow data
  // (docs/protocols/shadow-calibration.md) and the gateway's $0.001 call ceiling. Model and alias are always supplied by the operator, never selected in code.
  return z
    .object({
      policyVersion: z.string().regex(MODERATION_POLICY_VERSION).default(defaultVersion),
      modelAlias: z.string().min(1),
      model: z.string().min(1),
      confidenceThreshold: z.number().int().min(0).max(10000).default(6500),
      maxCostMicrousd: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(1000),
    })
    .strict()
    .parse(JSON.parse(source));
}
/** `MODERATION_CASE_CONFIG`, bound from the shadow report's `caseCalibration`; absent, no case opens. */
export function moderationCaseThresholds(
  source: string | undefined,
): ModerationCaseThresholds | undefined {
  if (source === undefined) return undefined;
  return z
    .object({
      confidenceBp: z.number().int().min(0).max(10000),
      // Repeated probing: the turn's own judgement alone never opens a case.
      probingCount: z.number().int().min(2).max(1000),
      probingWindowSeconds: z.number().int().min(1).max(31_536_000),
    })
    .strict()
    .parse(JSON.parse(source));
}
/** `ACTOR_REPLY_SHADOW_CONFIG`: the same shape, its own policy version, alias and model. */
export const actorReplyShadowPolicy = (source: string | undefined) =>
  moderationShadowPolicy(source, "actor-reply-shadow@1");

/**
 * Judges one committed actor reply (issue 271) and hands its contentless record to `record`. Every
 * fault is swallowed into a `failed` record or dropped: the reply was already delivered.
 */
export async function shadowActorReply(
  fiber: TurnFiber,
  reply: string,
  policy: ModerationShadowPolicy,
  decider: ShadowDecider | undefined,
  record: (record: ActorReplyShadowRecord) => void | Promise<void>,
): Promise<void> {
  await record(
    await judgeActorReply({
      subject: {
        tenantId: fiber.scope.tenantId,
        worldId: fiber.scope.worldId,
        actorId: fiber.actorId,
        sessionId: fiber.sessionId,
        messageId: fiber.messageId,
        reply,
      },
      policy,
      decider,
    }),
  );
}
export function moderationShadowDecider(
  environment: ModelGatewayEnvironment & { readonly RUNTIME_SIGNING_SECRET?: string },
  policy: ModerationShadowPolicy,
  fiber: TurnFiber,
  connect: FeatureConnection,
  adapter?: DecisionAdapter,
  recordDecision?: DecisionRecorder,
): ShadowDecider | undefined {
  const choice = worldModelGateway(environment);
  if (!adapter && !choice.key) return undefined;
  const alias = decisionAliasThroughGateway(
    decisionAlias({
      alias: policy.modelAlias,
      model: policy.model,
      maxCostMicrousd: policy.maxCostMicrousd,
    }),
    choice.name,
  );
  const gateway = engineGateway("moderation-shadow", {
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: {
      [alias.route.provider]: adapter ?? new AiSdkDecisionAdapter(choice.credentials),
    },
    budget: new InMemoryModelBudget(() => policy.maxCostMicrousd),
    accounting: featureAccounting(connect, fiber.scope, "moderation-shadow"),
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
export async function shadowActorMessage(
  client: PostgreSqlClient,
  participant: ConversationParticipant,
  fiber: TurnFiber,
  input: TurnInput,
  policy: ModerationShadowPolicy,
  decider: ShadowDecider | undefined,
  observe: (record: ModerationShadowRecord) => void = () => undefined,
  caseConfig?: string,
): Promise<void> {
  const store = new PostgreSqlModerationShadow(client);
  const reservation = await store.reserve(participant, fiber);
  let record = reservation.record;
  if (record === null) {
    record = await store.finish(
      participant,
      fiber,
      await judgeModeration({
        subject: {
          sessionId: fiber.sessionId,
          messageId: fiber.messageId,
          actorId: fiber.actorId,
          simulationTime: reservation.simulationTime,
          input: input.input,
        },
        policy,
        decider: reservation.existing ? undefined : decider,
        interrupted: reservation.existing,
      }),
    );
    // Observed once the new judgement is stored, before the journal append: a retry reuses the
    // stored record and is not observed again, so a failed append must not lose its telemetry.
    observe(record);
  }
  // Cases are opened from the stored judgement on every pass, a retry's too: an owner lost between
  // storing the judgement and opening its case still opens it. Opening is idempotent (one open
  // case per world, principal and kind), while telemetry above is emitted once.
  if (caseConfig !== undefined)
    await openModerationCases(client, participant, fiber, record, caseConfig);
  const raw = new PostgreSqlJournal(client);
  await journalModerationShadow(
    new VerifiedJournal(raw, JOURNAL_EVENT_REGISTRY),
    {
      ...fiber.scope,
      partitionId: reservation.partitionId,
      streamId: reservation.streamId,
      authorization: {
        tenantId: decodeOpaqueId(participant.tenantId, "TenantId"),
        principalId: decodeOpaqueId(participant.principalId, "PrincipalId"),
        privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
      },
    },
    record,
    raw,
  );
}

/**
 * Opens the turn's `provider_block` case (issue 270): the provider refused a call the turn made.
 * Opened whatever `MODERATION_CASE_CONFIG` says; telemetry, never a gate: a failure is only logged.
 * `blockTurn` (the actor's own model step was refused) also marks the running turn refused, in
 * the same transaction, so recovery answers it without another model call.
 */
export async function openProviderBlockCase(
  client: PostgreSqlClient,
  participant: ConversationParticipant,
  fiber: TurnFiber,
  policyVersion: string | null,
  blockTurn = false,
): Promise<void> {
  try {
    await new PostgreSqlModerationCases(client).open(
      participant,
      fiber,
      "provider_block",
      "provider_block",
      { policyVersion, confidenceBp: null, categories: [], probingCount: null },
      undefined,
      blockTurn,
    );
  } catch {
    console.warn(
      JSON.stringify({
        event: "moderation-case-failed",
        code: "provider-block-case-open-failed",
      }),
    );
  }
}

/** Opens the cases a new judgement supports. Telemetry, never a gate: a failure is only logged. */
async function openModerationCases(
  client: PostgreSqlClient,
  participant: ConversationParticipant,
  fiber: TurnFiber,
  record: ModerationShadowRecord,
  caseConfig: string,
): Promise<void> {
  let code = "moderation-case-config-invalid";
  try {
    const thresholds = moderationCaseThresholds(caseConfig);
    if (thresholds === undefined) return;
    code = "moderation-case-open-failed";
    const cases = new PostgreSqlModerationCases(client);
    for (const kind of moderationCaseKinds(record, thresholds))
      await cases.open(
        participant,
        fiber,
        kind,
        "judgement",
        moderationCaseEvidence(record, kind),
        thresholds,
      );
  } catch {
    console.warn(
      JSON.stringify({
        event: "moderation-case-failed",
        code,
      }),
    );
  }
}
