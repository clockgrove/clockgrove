import type {
  ConversationParticipant,
  ConversationStore,
  ShadowDecider,
  TurnFiber,
  UsageAdmissionGrant,
} from "@clockgrove/application";
import {
  decodeUsageAdmissionAnswer,
  type SpaceUsageAdmissionSource,
  type TurnUsageAdmissionSource,
  type UsageAdmissionRequestBody,
} from "@clockgrove/contracts";
import { Webhook } from "standardwebhooks";
import { now } from "./clock.js";
import type { TalkUsage } from "./cost-totals.js";
import { observeBudgets } from "./engine-telemetry.js";
import { playWait } from "./play-metrics.js";
import {
  configuredSigningSecret,
  type UsageSigningSecret,
  usageWebhookSecret,
} from "./usage-webhooks.js";

/** Decision: 2 s, since a player waits on the answer before the model is called. */
const ASK_TIMEOUT_MS = 2_000;
/** Decision: 4 KiB, ample for `{ "admit": false, "reason": … }` with a 64-character reason. */
const MAX_ANSWER_BYTES = 4_096;

export type SpendAdmission =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly cause: string };

export type AdmissionAnswer =
  | {
      readonly admitted: true;
      readonly reservePreviewRoute?: () => Promise<SpendAdmission>;
      /** Records what the call spent, where its admission is held per space (`holdSpaceCall`). */
      readonly settle?: (usage: TalkUsage, costMicrousd: number | null) => Promise<void>;
      /** The most provider calls admitted, where a job asked for several (`SpaceCaller.calls`). */
      readonly calls?: number;
    }
  | { readonly admitted: false; readonly cause: string };

/** A space's admission outside any turn: its mode and budgets' answer and its hook (`admit_space_usage`). */
export interface SpaceAdmissionGrant {
  readonly decision: "admitted" | "refused";
  readonly cause: string | null;
  readonly hook: { readonly hookId: string; readonly url: string } | null;
  readonly admission: UsageAdmissionRequestBody["admission"];
}

/** `admit_space_usage`'s row as the grant its caller goes on with. */
export function spaceAdmission(
  scope: { worldId: string; timelineId: string; spaceId: string },
  source: SpaceUsageAdmissionSource,
  answered: Readonly<Record<string, unknown>>,
): SpaceAdmissionGrant {
  const row = answered as {
    readonly decision: "admitted" | "refused";
    readonly cause: string | null;
    readonly hook_id: string | null;
    readonly hook_url: string | null;
    readonly principal_id: string;
    readonly persona_id: string | null;
    readonly calls: number;
  };
  return {
    decision: row.decision,
    cause: row.cause,
    hook:
      row.hook_id === null || row.hook_url === null
        ? null
        : { hookId: row.hook_id, url: row.hook_url },
    admission: {
      category: "model_call",
      source,
      resource: null,
      worldId: scope.worldId,
      timelineId: scope.timelineId,
      spaceId: scope.spaceId,
      principalId: row.principal_id,
      personaId: row.persona_id,
      actorId: null,
      sessionId: null,
      runId: null,
      ...(row.calls > 1 && { calls: row.calls }),
    },
  };
}

const UNAVAILABLE: AdmissionAnswer = { admitted: false, cause: "usage_admission_unavailable" };

/**
 * Asks the space's budgets, then its hook, before a call (`docs/protocols/usage.md`, "Admission
 * before spend"). Model calls require a store that can establish the timeline and its budget.
 */
export async function admitSpend(
  stores: <T>(operation: (store: ConversationStore) => Promise<T>) => Promise<T>,
  send: typeof fetch,
  deploymentSecret: UsageSigningSecret | undefined,
  participant: ConversationParticipant,
  fiber: TurnFiber,
  category: "model_call" | "tool_call",
  resource?: string,
  source: TurnUsageAdmissionSource = "run_step",
  previewProviderWithheld = false,
  initialGrant?: UsageAdmissionGrant,
): Promise<AdmissionAnswer> {
  const requestGrant = () =>
    stores(async (store) =>
      store.admitUsage?.(participant, fiber, category, resource, source, previewProviderWithheld),
    );
  const grant = initialGrant ?? (await requestGrant());
  if (grant === undefined) {
    return category === "model_call"
      ? { admitted: false, cause: "preview_model_budget_exhausted" }
      : { admitted: true };
  }
  if (grant.budgetSnapshots) observeBudgets(grant);
  if (grant.decision === "refused") return { admitted: false, cause: String(grant.cause) };
  if (grant.previewModel) {
    return {
      admitted: true,
      reservePreviewRoute: async () => {
        const route = await requestGrant();
        if (route?.decision === "refused") return { admitted: false, cause: String(route.cause) };
        return route?.decision === "admitted" && route.previewModel === true
          ? { admitted: true }
          : { admitted: false, cause: "preview_model_budget_exhausted" };
      },
    };
  }
  return askGrantedHook(grant, send, deploymentSecret);
}

/** Asks a space's admission for a call outside any turn, such as the personal-details judge's. */
export async function admitSpaceSpend(
  grant: SpaceAdmissionGrant,
  send: typeof fetch,
  deploymentSecret: UsageSigningSecret | undefined,
): Promise<SpendAdmission> {
  if (grant.decision === "refused") return { admitted: false, cause: String(grant.cause) };
  return askGrantedHook(grant, send, deploymentSecret);
}

function askGrantedHook(
  grant: Pick<SpaceAdmissionGrant, "hook" | "admission">,
  send: typeof fetch,
  deploymentSecret: UsageSigningSecret | undefined,
): Promise<AdmissionAnswer> {
  const { hook } = grant;
  if (hook === null) return Promise.resolve({ admitted: true });
  return playWait("usageHookMs", () =>
    askAdmissionHook(send, configuredSigningSecret(deploymentSecret), hook, grant.admission),
  );
}

/**
 * A shadow's decider that asks admission right before its model call. A refusal is the decision's
 * failure `usage_refused:<cause>` with no call made, so its record and usage event show it; an
 * admission that cannot be asked refuses too.
 */
export function admittedShadowDecider(
  decider: ShadowDecider | undefined,
  admit: () => Promise<AdmissionAnswer>,
): ShadowDecider | undefined {
  if (decider === undefined) return undefined;
  return {
    async pick(request) {
      const admission = await admit().catch(() => UNAVAILABLE);
      if (admission.admitted) {
        let spent: { usage: TalkUsage; costMicrousd: number | null } = {
          usage: { calls: 1, inputTokens: null, outputTokens: null },
          costMicrousd: null,
        };
        try {
          const picked = await decider.pick(request);
          spent = {
            usage: picked.usage ?? spent.usage,
            costMicrousd: picked.costMicrousd ?? null,
          };
          return picked;
        } finally {
          await admission.settle?.(spent.usage, spent.costMicrousd);
        }
      }
      return {
        status: "failed",
        code: `usage_refused:${admission.cause}`,
        model: "none",
        latencyMs: 0,
        costMicrousd: 0,
        usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
      };
    },
  };
}

/**
 * Asks the developer's hook whether a call may be made (`docs/protocols/usage.md`). The post is
 * signed as Standard Webhooks with the hook's own secret. Anything but a valid 2xx answer within
 * the timeout refuses, so a hook that is down never lets spend through.
 */
export async function askAdmissionHook(
  send: typeof fetch,
  deploymentSecret: string | undefined,
  hook: { readonly hookId: string; readonly url: string },
  admission: UsageAdmissionRequestBody["admission"],
): Promise<AdmissionAnswer> {
  if (deploymentSecret === undefined || deploymentSecret === "") return UNAVAILABLE;
  try {
    const body = JSON.stringify({ type: "usage.admission", admission });
    const messageId = `admission_${crypto.randomUUID()}`;
    const sentAt = new Date(Math.floor(now() / 1000) * 1000);
    const secret = await usageWebhookSecret(deploymentSecret, hook.hookId);
    const response = await send(hook.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": messageId,
        "webhook-timestamp": String(sentAt.getTime() / 1000),
        "webhook-signature": new Webhook(secret).sign(messageId, sentAt, body),
      },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
    });
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel();
      return UNAVAILABLE;
    }
    const answer = decodeUsageAdmissionAnswer(JSON.parse(await boundedText(response)));
    return answer.admit
      ? { admitted: true }
      : { admitted: false, cause: `usage_admission_refused:${answer.reason}` };
  } catch {
    return UNAVAILABLE;
  }
}

async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel();
      throw new Error("admission answer too large");
    }
    chunks.push(value);
  }
  const answer = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    answer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(answer);
}
