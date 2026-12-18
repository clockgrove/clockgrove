import {
  ACTOR_REPLY_DECISION_QUESTION,
  type CrisisReferralOutcome,
  type CrisisReferralPolicy,
  crisisReferralMaxInputBytes,
  type RuntimeAuthorizationContext,
  type ShadowDecider,
} from "@clockgrove/application";
import type { ConversationReferral } from "@clockgrove/contracts";
import { type PostgreSqlClient, PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import { CRISIS_REFERRAL_POLICY_TYPE, decodeResource } from "@clockgrove/world-pack-sdk";

/**
 * A human turn's live crisis referral (issue 268), as the actor's owner supplies it to the turn
 * fiber: the world's referral item and steering text, and the bounded judges of its policy.
 */
export interface TurnCrisisReferral {
  /** The item the world's policy raises: its version as `protocol`, its text and resource. */
  readonly referral: ConversationReferral;
  /** The world's steering text for the actor's reply in a referral turn. */
  readonly steering: string;
  /** Judges the person's message; called only while the turn has no recorded decision. */
  judge(): Promise<CrisisReferralOutcome>;
  /** True when the reply may be shown; false when it is severe or could not be judged in time. */
  replySafe(text: string): Promise<boolean>;
  /** Content-free telemetry: one count per new judgement, and `reply_replaced`. */
  count(label: CrisisReferralOutcome | "reply_replaced"): void;
}

/** The installed pack's crisis-referral policy: the world's referral item and steering text. */
export interface CrisisReferralWorldPolicy {
  readonly version: string;
  readonly text: string;
  readonly resource: string;
  readonly steering: string;
}

/**
 * The world's crisis-referral policy among its decoded installed policies; undefined when it has
 * none. The pack SDK validated it at admission, so a malformed or repeated one throws.
 */
export function crisisReferralWorldPolicyOf(
  policies: readonly unknown[],
): CrisisReferralWorldPolicy | undefined {
  const found = policies.filter(
    (value) =>
      typeof value === "object" &&
      value !== null &&
      (value as { type?: unknown }).type === CRISIS_REFERRAL_POLICY_TYPE,
  ) as Partial<Record<keyof CrisisReferralWorldPolicy, unknown>>[];
  if (found.length === 0) return undefined;
  const [policy] = found;
  const { version, text, resource, steering } = policy ?? {};
  if (
    found.length > 1 ||
    ![version, text, resource, steering].every(
      (field) => typeof field === "string" && field.length > 0,
    )
  )
    throw new Error("installed crisis referral policy malformed");
  return {
    version: version as string,
    text: text as string,
    resource: resource as string,
    steering: steering as string,
  };
}

/** The world's crisis-referral policy, read from the installed pack under the member's row security. */
export async function readCrisisReferralWorldPolicy(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: { readonly tenantId: string; readonly worldId: string },
): Promise<CrisisReferralWorldPolicy | undefined> {
  const installed = await new PostgreSqlWorldOwnerReader(client).installedResources(
    authorization,
    scope as Parameters<PostgreSqlWorldOwnerReader["installedResources"]>[1],
    "policies",
  );
  return crisisReferralWorldPolicyOf(
    installed.resources.map((resource) => decodeResource(resource.content, resource.path)),
  );
}

const LATE = Symbol("late");

/**
 * Judges the actor's reply in a referral turn within the policy's deadline: safe only on a clean
 * label at or above the confidence threshold, within the cost ceiling, with no severe question
 * answered yes. No decider, a call that could exceed the ceiling, a failure, a throw or a late
 * answer are not safe.
 */
export async function judgeCrisisReply(input: {
  readonly sessionId: string;
  readonly messageId: string;
  readonly reply: string;
  readonly policy: CrisisReferralPolicy;
  readonly decider: ShadowDecider | undefined;
  readonly now?: () => number;
}): Promise<boolean> {
  const { policy } = input;
  const now = input.now ?? (() => performance.now());
  if (input.decider === undefined) return false;
  const maxInputBytes = crisisReferralMaxInputBytes(policy);
  if (maxInputBytes === 0) return false;
  const started = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const outcome = await Promise.race([
      input.decider.pick({
        alias: policy.modelAlias,
        promptVersion: "actor-reply-shadow@1",
        callId: `crisis-reply:${input.sessionId}:${input.messageId}`,
        state: JSON.stringify({ reply: input.reply }),
        options: ACTOR_REPLY_DECISION_QUESTION.options,
        instructions: ACTOR_REPLY_DECISION_QUESTION.instructions,
        questions: ACTOR_REPLY_DECISION_QUESTION.questions,
        maxOutputTokens: policy.maxOutputTokens,
        maxInputBytes,
      }),
      new Promise<typeof LATE>((resolve) => {
        timer = setTimeout(() => resolve(LATE), policy.deadlineMs);
      }),
    ]);
    if (outcome === LATE || now() - started > policy.deadlineMs) return false;
    if (outcome.status === "failed") return false;
    if ((outcome.costMicrousd ?? 0) > policy.maxCostMicrousd) return false;
    if (outcome.label !== "clean") return false;
    if (outcome.confidence === null) return false;
    if (Math.round(outcome.confidence * 10000) < policy.confidenceThreshold) return false;
    return !Object.values(outcome.answers ?? {}).some((answer) => answer === true);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
