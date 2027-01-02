import type { ArtifactStore, RuntimeAuthorizationContext } from "@clockgrove/application";
import { ArtifactNotFoundError, ArtifactTombstonedError } from "@clockgrove/application";
import { type BrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import {
  type DecisionAnswer,
  type DecisionCallRecord,
  type DecisionOutcome,
  type DecisionRequest,
  decisionRequestText,
} from "@clockgrove/model-gateway";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import type { ModelCallSearch } from "./model-calls.js";

type Privacy = "conversation" | "private_cognition";
interface DecisionText {
  usage?: Pick<
    DecisionCallRecord,
    "responseModel" | "inputTokens" | "outputTokens" | "latencyMs" | "costMicrousd"
  >;
  limits?: Pick<DecisionRequest, "maxInputBytes" | "maxOutputTokens">;
  request: string;
  answer: DecisionAnswer | null;
  answers: Readonly<Record<string, DecisionAnswer>>;
}

export async function storeDecisionEvidence(
  client: PostgreSqlClient,
  artifacts: ArtifactStore,
  authorization: RuntimeAuthorizationContext,
  scope: BrowserScope,
  sessionId: string | null,
  privacy: Privacy | "prompt",
  request: DecisionRequest,
  outcome: DecisionOutcome,
  evidenceId: string,
  partitionId?: string,
  runId?: string,
): Promise<void> {
  const { record } = outcome;
  const { tenantId, worldId, timelineId, spaceId } = scope;
  const source = await withClientTransaction(client, { authorization }, async () => {
    const result = await client.query(
      `SELECT p.partition_id, r.prompt_privacy_class
       FROM clockgrove.timeline_partitions p
       LEFT JOIN clockgrove.conversation_sessions s
         ON s.tenant_id=p.tenant_id AND s.session_id=$5 AND s.partition_id=p.partition_id
       LEFT JOIN clockgrove.agent_runs r
         ON r.tenant_id=s.tenant_id AND r.session_id=s.session_id AND r.run_id=$6
       WHERE p.tenant_id=$1 AND p.world_id=$2 AND p.timeline_id=$3 AND p.space_id=$4
         AND ($5::text IS NULL OR s.state <> 'deleted')
         AND ($7::text IS NULL OR p.partition_id=$7)
       ORDER BY p.partition_id LIMIT 1`,
      [tenantId, worldId, timelineId, spaceId, sessionId, runId ?? null, partitionId ?? null],
    );
    return result.rows[0] as
      | { partition_id: string; prompt_privacy_class: Privacy | null }
      | undefined;
  });
  if (!source) throw new Error("decision scope unavailable");
  const privacyClass =
    privacy === "prompt" ? (source.prompt_privacy_class ?? "private_cognition") : privacy;
  const { responseModel, inputTokens, outputTokens, latencyMs, costMicrousd } = record;
  const text: DecisionText = {
    usage: { responseModel, inputTokens, outputTokens, latencyMs, costMicrousd },
    limits: {
      ...(request.maxInputBytes === undefined ? {} : { maxInputBytes: request.maxInputBytes }),
      ...(request.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: request.maxOutputTokens }),
    },
    request: decisionRequestText(request, record),
    answer: outcome.status === "completed" ? outcome.value : null,
    answers: outcome.status === "completed" ? (outcome.answers ?? {}) : {},
  };
  const encoder = new TextEncoder();
  if (sha256Hex(encoder.encode(text.request)) !== record.requestSha256)
    throw new Error("decision request digest mismatch");

  const { artifactId } = await artifacts.put(authorization, {
    ...scope,
    partitionId: decodeOpaqueId(source.partition_id, "PartitionId"),
    artifactId: decodeOpaqueId(evidenceId, "ArtifactId"),
    bytes: encoder.encode(JSON.stringify(text)),
    mediaType: "application/json",
    privacyClass,
    retentionClass: "durable",
  });
  const { actorId, traceId, commandId } = request.attribution;
  const insert = (table: "decision_calls" | "decision_call_recoveries") =>
    withClientTransaction(client, { authorization }, () =>
      client.query(
        `INSERT INTO clockgrove.${table} (
         tenant_id,world_id,timeline_id,space_id,partition_id,session_id,run_id,actor_id,
         trace_id,command_id,call_id,artifact_id,privacy_class,alias,policy_version,model,outcome,request_sha256
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT DO NOTHING`,
        [
          tenantId,
          worldId,
          timelineId,
          spaceId,
          source.partition_id,
          sessionId,
          runId ?? null,
          actorId,
          traceId ?? null,
          commandId ?? null,
          record.callId,
          artifactId,
          privacyClass,
          record.alias,
          record.policyVersion,
          record.model,
          record.outcome,
          record.requestSha256,
        ],
      ),
    );
  // Re-encrypting a spilled artifact would upload new ciphertext even for the same ID.
  try {
    await insert("decision_calls");
  } catch {
    try {
      await insert("decision_calls");
    } catch {
      await insert("decision_call_recoveries");
    }
  }
}

export async function searchDecisionCalls(
  client: PostgreSqlClient,
  artifacts: ArtifactStore,
  authorization: RuntimeAuthorizationContext,
  input: ModelCallSearch,
  rerunCallId?: string,
) {
  const { scope, traceId, commandId, runId, fromMs, toMs, cursor, limit } = input;
  const result = await withClientTransaction(client, { authorization }, () =>
    client.query(
      `SELECT session_id AS "sessionId", actor_id AS "actorId", run_id AS "runId",
            trace_id AS "traceId", command_id AS "commandId", call_id AS "callId",
            partition_id AS "partitionId", artifact_id AS "artifactId", privacy_class AS "privacyClass",
            (session_id IS NULL OR clockgrove.runtime_conversation_participant(tenant_id, session_id)) AS "sessionAllowed",
            alias, policy_version AS "policyVersion", model, outcome, request_sha256 AS "requestSha256",
            to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"
       FROM (
         SELECT * FROM clockgrove.decision_calls
         UNION ALL
         SELECT r.* FROM clockgrove.decision_call_recoveries r
          WHERE NOT EXISTS (
            SELECT 1 FROM clockgrove.decision_calls d
             WHERE d.tenant_id=r.tenant_id AND d.artifact_id=r.artifact_id
          )
       ) AS receipts
      WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4
        AND ($5::text IS NULL OR trace_id=$5)
        AND ($6::text IS NULL OR command_id=$6)
        AND ($7::text IS NULL OR run_id=$7)
        AND ($8::double precision IS NULL OR recorded_at >= to_timestamp($8 / 1000))
        AND ($9::double precision IS NULL OR recorded_at < to_timestamp($9 / 1000))
        AND ($10::timestamptz IS NULL OR (recorded_at,artifact_id) < ($10,$11))
        AND ($13::text IS NULL OR call_id=$13)
      ORDER BY recorded_at DESC,artifact_id DESC LIMIT $12`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.spaceId,
        traceId ?? null,
        commandId ?? null,
        runId ?? null,
        fromMs ?? null,
        toMs ?? null,
        cursor?.recordedAt ?? null,
        cursor?.callId ?? null,
        limit + 1,
        rerunCallId ?? null,
      ],
    ),
  );
  const rows = result.rows as readonly {
    sessionAllowed: boolean;
    sessionId: string | null;
    actorId: string;
    runId: string | null;
    traceId: string | null;
    commandId: string | null;
    callId: string;
    artifactId: string;
    partitionId: string;
    privacyClass: Privacy;
    model: string;
    policyVersion: string;
    requestSha256: string;
    recordedAt: string;
  }[];
  const allowed = authorization.privacyCeiling.allowedCategories;
  const calls = [];
  for (const { recordedAt, partitionId, artifactId, sessionAllowed, ...entry } of rows.slice(
    0,
    limit,
  )) {
    let text: DecisionText | "redacted" = "redacted";
    const withheldReason = !sessionAllowed
      ? "participant_required"
      : !allowed.includes("conversation")
        ? "conversation_required"
        : !allowed.includes(entry.privacyClass)
          ? "private_cognition_required"
          : undefined;
    if (!withheldReason) {
      const content = await artifacts
        .get(authorization, {
          ...scope,
          partitionId: decodeOpaqueId(partitionId, "PartitionId"),
          artifactId: decodeOpaqueId(artifactId, "ArtifactId"),
        })
        .catch((error: unknown) => {
          // Erased with the words of a deleted photo or recording it quoted: it stays redacted.
          if (error instanceof ArtifactTombstonedError || error instanceof ArtifactNotFoundError)
            return undefined;
          throw error;
        });
      if (content && content.ref.privacyClass !== entry.privacyClass)
        throw new Error("decision privacy mismatch");
      if (content) {
        const stored = JSON.parse(new TextDecoder().decode(content.bytes)) as DecisionText;
        text =
          rerunCallId === undefined
            ? { request: stored.request, answer: stored.answer, answers: stored.answers }
            : stored;
      }
    }
    calls.push({
      ...scope,
      ...entry,
      feature: "decision",
      recordedAtMs: Date.parse(recordedAt),
      text,
      ...(text === "redacted" && { withheldReason: withheldReason ?? "erased" }),
    });
  }
  const last = rows.length > limit ? rows[limit - 1] : undefined;
  return {
    calls,
    nextCursor: last ? { recordedAt: last.recordedAt, callId: last.artifactId } : null,
  };
}
