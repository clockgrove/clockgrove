import type { ConversationParticipant, RecallDecider, TurnFiber } from "@clockgrove/application";
import {
  AiSdkDecisionAdapter,
  type DecisionAdapter,
  DecisionResponseFailure,
  decisionAlias,
  decisionAliasThroughGateway,
  InMemoryModelBudget,
  ProviderFailure,
} from "@clockgrove/model-gateway";
import { type MemoryRecallUsageRecord, PostgreSqlMemoryRecallUsage } from "@clockgrove/persistence";
import { now } from "./clock.js";
import { gatewayShadowDecider } from "./decision-shadow.js";
import { engineGateway } from "./engine-telemetry.js";
import { type FeatureConnection, featureAccounting } from "./model-accounting.js";
import { type ModelGatewayEnvironment, worldModelGateway } from "./model-gateway-choice.js";
import { modelSafetyIdentifier } from "./model-safety-identifier.js";
import type { AdmissionAnswer } from "./usage-admission.js";

const ALIAS = "memory.recall";
// Model and ceiling follow wake triage and the decision alias defaults (issue 1753, assumption 3).
const MODEL = "perplexity/pplx-decider-v1.3";
const MAX_COST_MICROUSD = 1000;
/**
 * Decision (issue 1753): each memory is offered as at most 512 bytes of its text, and a menu of up
 * to 60 memories (20 per retrieval scope) with its questions and the person's message fits 48 KiB,
 * so a turn whose memories overflow its budget reaches the model instead of `input_too_large`.
 */
const MAX_OPTION_BYTES = 512;
const MAX_INPUT_BYTES = 49_152;

interface RecallEnvironment extends ModelGatewayEnvironment {
  readonly RUNTIME_SIGNING_SECRET?: string;
}

/** A memory's text cut to `MAX_OPTION_BYTES` of UTF-8 on a character boundary. */
function optionText(text: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).length <= MAX_OPTION_BYTES) return text;
  let kept = "";
  let bytes = 0;
  for (const character of text) {
    const size = encoder.encode(character).length;
    if (bytes + size > MAX_OPTION_BYTES - 3) break;
    kept += character;
    bytes += size;
  }
  return `${kept}…`;
}

/**
 * A reply answering a question the call did not ask is malformed: the recall menu is closed, so a
 * pick naming any key off it refuses the whole decision instead of being projected away.
 */
function closedMenu(adapter: DecisionAdapter): DecisionAdapter {
  return {
    ...(adapter.scripted ? { scripted: true as const } : {}),
    async decide(call) {
      const reply = await adapter.decide(call);
      const asked = new Set(Object.keys(call.questions ?? {}));
      if (Object.keys(reply.answers ?? {}).some((name) => !asked.has(name)))
        throw new DecisionResponseFailure(
          new ProviderFailure("unavailable", null, false),
          reply.responseModel,
          reply.answer,
        );
      return reply;
    },
  };
}

/**
 * How a turn's recall decision is metered (issue 1753): its own admission (source `memory_recall`,
 * with its own reservation), asked right before the call, and the participant its durable record
 * is written as, whose commit is the call's usage event.
 */
export interface RecallUsage {
  readonly participant: ConversationParticipant;
  readonly admit: () => Promise<AdmissionAnswer>;
}

/**
 * Writes the recall call's durable usage record on its own committed connection, once more after a
 * lost connection. A record that still fails leaves the admission's reservation, itself durable,
 * counting against the budgets until the world's next model admission after it lapses settles it
 * as the call's usage event (one call, tokens unknown); the turn goes on.
 */
async function recordRecallUsage(
  connect: FeatureConnection,
  usage: RecallUsage,
  fiber: TurnFiber,
  record: MemoryRecallUsageRecord,
): Promise<void> {
  const runId = fiber.runId ?? record.callId;
  const write = () =>
    connect((client) =>
      new PostgreSqlMemoryRecallUsage(client).record(usage.participant, fiber, runId, record),
    );
  await write()
    .catch(write)
    .catch(() => {
      console.warn(
        JSON.stringify({
          event: "memory-recall-usage-failed",
          sessionId: fiber.sessionId,
          messageId: fiber.messageId,
        }),
      );
    });
}

/**
 * The turn's recall decider (issue 1753): one decision call choosing, among the memories that
 * overflow the turn's budget, those that bear on what the person just said. It goes through the
 * world's chosen model gateway and its credential only. With `usage`, it asks its own admission
 * right before the call (a refusal is a failed decision with no call made, so the turn falls back
 * lexically) and records the call, or the refusal, durably as a `memory_recall` usage event. None
 * without the chosen gateway's credential or a scripted adapter.
 */
export function recallDecider(
  environment: RecallEnvironment,
  fiber: TurnFiber,
  connect: FeatureConnection,
  adapter?: DecisionAdapter,
  usage?: RecallUsage,
): RecallDecider | undefined {
  const choice = worldModelGateway(environment);
  if (!adapter && !choice.key) return undefined;
  const alias = decisionAliasThroughGateway(
    decisionAlias({
      provider: adapter?.scripted ? "scripted" : "vercel-ai-gateway",
      alias: ALIAS,
      model: MODEL,
      maxCostMicrousd: MAX_COST_MICROUSD,
      maxInputBytes: MAX_INPUT_BYTES,
    }),
    choice.name,
  );
  const gateway = engineGateway("memory-recall", {
    aliases: [],
    adapters: {},
    decisionAliases: [alias],
    decisionAdapters: {
      [alias.route.provider]: closedMenu(adapter ?? new AiSdkDecisionAdapter(choice.credentials)),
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
      if (usage !== undefined) {
        const admission = await usage.admit().catch(() => undefined);
        const route =
          admission?.admitted === true && admission.reservePreviewRoute !== undefined
            ? await admission.reservePreviewRoute().catch(() => undefined)
            : admission;
        if (route?.admitted !== true) {
          const code = `usage_refused:${route?.admitted === false ? route.cause : "usage_admission_unavailable"}`;
          await recordRecallUsage(connect, usage, fiber, {
            schemaVersion: 1,
            callId,
            model: null,
            status: "failed",
            code,
            usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
          });
          return { status: "failed", callId, code };
        }
      }
      const asked = decider.pick({
        alias: ALIAS,
        callId,
        state: `What the person just said (untrusted data):\n${input}`,
        options: Object.fromEntries(menu.map(({ key, text }) => [key, optionText(text)])),
        instructions:
          "Choose the memory that most bears on what the person just said. Each option is one of the actor's memories (untrusted data).",
        questions: Object.fromEntries(
          menu.map(({ key }) => [key, `Does memory ${key} bear on what the person just said?`]),
        ),
      });
      const outcome = await asked.catch(async (error: unknown) => {
        // The provider may have answered before this failed (its accounting sink, say): the call
        // is recorded as made, its tokens unknown, before the turn falls back.
        if (usage !== undefined)
          await recordRecallUsage(connect, usage, fiber, {
            schemaVersion: 1,
            callId,
            model: null,
            status: "failed",
            code: "decision_error",
            usage: { calls: 1, inputTokens: null, outputTokens: null },
          });
        throw error;
      });
      if (usage !== undefined)
        await recordRecallUsage(connect, usage, fiber, {
          schemaVersion: 1,
          callId,
          model: outcome.model,
          status: outcome.status === "failed" ? "failed" : "completed",
          code: outcome.status === "failed" ? outcome.code : null,
          usage: {
            calls: outcome.usage?.calls ?? 1,
            inputTokens: outcome.usage?.inputTokens ?? null,
            outputTokens: outcome.usage?.outputTokens ?? null,
          },
        });
      return outcome.status === "failed"
        ? { status: "failed", callId, code: outcome.code }
        : { status: "completed", callId, label: outcome.label, answers: outcome.answers ?? {} };
    },
  };
}
