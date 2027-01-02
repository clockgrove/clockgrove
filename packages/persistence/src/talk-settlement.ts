import type { ArtifactInput, ConversationParticipant, ModelUsage } from "@clockgrove/application";
import { PostgreSqlRunRecorder } from "./postgres-runs.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

interface TalkCall {
  readonly sessionId: string;
  readonly callId: string;
  readonly record: Readonly<Record<string, unknown>>;
  readonly usage: ModelUsage;
  readonly source?: ArtifactInput;
  readonly saveSource: (client: PostgreSqlClient) => Promise<void>;
}

// One gateway record covers all route attempts. The next step cannot start until
// this one checkpoints. A simultaneous turn by the same participant has its own run.
const pending = new WeakMap<ConversationParticipant, Map<string, TalkCall>>();

export function deferTalkCall(owner: ConversationParticipant, runId: string, call: TalkCall) {
  const runs = pending.get(owner) ?? new Map<string, TalkCall>();
  runs.set(runId, call);
  pending.set(owner, runs);
}

export function pendingTalkCalls(owner: ConversationParticipant, runId: string) {
  const call = pending.get(owner)?.get(runId);
  return call ? [call] : [];
}

export function clearTalkCalls(owner: ConversationParticipant, runId: string) {
  pending.get(owner)?.delete(runId);
}

/** A refused or interrupted answer has no commit in which to settle the provider's bill. */
export async function flushTalkCalls(
  client: PostgreSqlClient,
  owner: ConversationParticipant,
  runId: string,
) {
  const call = pending.get(owner)?.get(runId);
  if (!call) return;
  await withClientTransaction(client, { authorization: owner }, async () => {
    const recorder = new PostgreSqlRunRecorder(client);
    await recorder.settleModelCall(owner.tenantId, call.sessionId, runId, call.callId, call.record);
    await recorder.interruptedModelStep(owner.tenantId, runId, call.usage);
  });
  clearTalkCalls(owner, runId);
  // Rerun evidence is best effort. A failure here must not prevent closing the run.
  try {
    await call.saveSource(client);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "model_call_evidence_not_recorded",
        callId: call.callId,
        reason: error instanceof Error ? error.name : "unknown",
      }),
    );
  }
}
