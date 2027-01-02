import {
  type ArtifactInput,
  ArtifactNotFoundError,
  type ArtifactStore,
  ArtifactTombstonedError,
  AuthorizationRefusedError,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import { type BrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import type {
  DecisionAnswer,
  DecisionRequest,
  ModelCallRecord,
  ModelRequest,
} from "@clockgrove/model-gateway";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";
import { searchDecisionCalls } from "./decision-evidence.js";

type TalkRequest = Pick<ModelRequest, "alias" | "system" | "messages">;
export interface Original {
  answer: unknown;
  answers?: Readonly<Record<string, DecisionAnswer>>;
  model: string | null;
  tokens: { inputTokens: number | null; outputTokens: number | null };
  costMicrousd: number | null;
  latencyMs: number | null;
}

export type RerunSource =
  | { feature: "talk"; runId: string; request: TalkRequest; original: Original }
  | {
      feature: "decision";
      model: string;
      policyVersion: string;
      request: Omit<DecisionRequest, "callId" | "attribution">;
      original: Original;
    };

const encoder = new TextEncoder();
function talkArtifact(callId: string) {
  return decodeOpaqueId(`talk-call:${sha256Hex(encoder.encode(callId))}`, "ArtifactId");
}
export type TalkStep = {
  step: number;
  partition_id: string;
  input_privacy_class: "conversation" | "private_cognition";
};

export async function runningTalkStep(
  client: PostgreSqlClient,
  scope: BrowserScope,
  runId: string,
): Promise<TalkStep | undefined> {
  const result = await client.query(
    `SELECT r.partition_id,m.step,m.input_privacy_class FROM clockgrove.agent_runs r
      JOIN clockgrove.run_steps m USING (tenant_id,run_id,session_id)
      WHERE r.tenant_id=$1 AND r.world_id=$2 AND r.timeline_id=$3 AND r.space_id=$4 AND r.run_id=$5
        AND m.kind='model_attempt' AND m.status='running'`,
    [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, runId],
  );
  const row = result.rows[0] as TalkStep | undefined;
  return result.rows.length === 1 && row?.input_privacy_class ? row : undefined;
}

export function talkSource(
  scope: BrowserScope,
  row: TalkStep,
  record: ModelCallRecord,
  { alias, system, messages }: TalkRequest,
  answer: unknown,
): ArtifactInput {
  const privacyClass = row.input_privacy_class;
  return {
    ...scope,
    partitionId: decodeOpaqueId(row.partition_id, "PartitionId"),
    artifactId: talkArtifact(record.callId),
    privacyClass,
    mediaType: "application/json",
    retentionClass: "durable",
    bytes: encoder.encode(
      JSON.stringify({
        request: { alias, system, messages },
        answer,
        requestSha256: record.requestSha256,
      }),
    ),
  };
}

export async function storeTalkSource(
  artifacts: ArtifactStore,
  authorization: RuntimeAuthorizationContext,
  source: ArtifactInput,
) {
  const { privacyClass } = source;
  // As for the run prompt, additional authority is local to the actor's encrypted write.
  const ceiling = authorization.privacyCeiling;
  await artifacts.put(
    {
      ...authorization,
      privacyCeiling: {
        ...ceiling,
        allowedCategories: [...new Set([...ceiling.allowedCategories, privacyClass])],
      },
    },
    source,
  );
}

export async function loadRerunSource(
  client: PostgreSqlClient,
  artifacts: ArtifactStore,
  authorization: RuntimeAuthorizationContext,
  scope: BrowserScope,
  feature: "talk" | "decision",
  callId: string,
): Promise<RerunSource | null> {
  const allowed = authorization.privacyCeiling.allowedCategories;
  if (!allowed.includes("conversation"))
    throw new AuthorizationRefusedError("conversation refused");
  try {
    if (feature === "decision") {
      const { calls, nextCursor } = await searchDecisionCalls(
        client,
        artifacts,
        authorization,
        { scope, limit: 1 },
        callId,
      );
      const row = calls[0];
      if (!row || nextCursor) return null;
      if (row.text === "redacted") throw new AuthorizationRefusedError("decision text refused");
      const { request, answer, answers, usage, limits } = row.text;
      if (sha256Hex(encoder.encode(request)) !== row.requestSha256)
        throw new Error("decision digest mismatch");
      const [alias, , state, question, extra, version] = JSON.parse(request) as [
        string,
        string,
        string,
        DecisionRequest["question"],
        (DecisionRequest["questions"] | string)?,
        string?,
      ];
      const promptVersion = typeof extra === "string" ? extra : version;
      return {
        feature,
        model: row.model,
        policyVersion: row.policyVersion,
        request: {
          alias,
          state,
          question,
          ...limits,
          ...(typeof extra === "object" ? { questions: extra } : {}),
          ...(promptVersion === undefined ? {} : { promptVersion }),
        },
        original: {
          answer,
          answers,
          model: usage?.responseModel ?? row.model,
          tokens: {
            inputTokens: usage?.inputTokens ?? null,
            outputTokens: usage?.outputTokens ?? null,
          },
          costMicrousd: usage?.costMicrousd ?? null,
          latencyMs: usage?.latencyMs ?? null,
        },
      };
    }
    const result = await withClientTransaction(client, { authorization }, () =>
      client.query(
        `SELECT r.run_id,r.partition_id,m.step,m.input_privacy_class,c.evidence,s.state,
        clockgrove.runtime_conversation_participant(c.tenant_id,c.session_id) AS participant
        FROM clockgrove.model_calls c JOIN clockgrove.agent_runs r USING(tenant_id,world_id,run_id)
        JOIN clockgrove.run_steps m ON m.tenant_id=c.tenant_id AND m.run_id=c.run_id
          AND m.session_id=c.session_id AND m.kind='model_attempt' AND m.step::text=c.evidence->>'modelStep'
        LEFT JOIN clockgrove.conversation_sessions s ON s.tenant_id=c.tenant_id AND s.session_id=c.session_id
        WHERE c.tenant_id=$1 AND c.world_id=$2 AND r.timeline_id=$3 AND r.space_id=$4
          AND c.call_id=$5 AND c.evidence IS NOT NULL`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, callId],
      ),
    );
    const row = result.rows[0] as
      | (TalkStep & {
          run_id: string;
          participant: boolean;
          state: string | null;
          evidence: Pick<ModelCallRecord, "requestSha256" | "costMicrousd" | "attempts">;
        })
      | undefined;
    if (!row) return null;
    if (!row.participant || !allowed.includes(row.input_privacy_class))
      throw new AuthorizationRefusedError("Talk text refused");
    if (!row.state || row.state === "deleted") return null;
    const content = await artifacts.get(authorization, {
      ...scope,
      partitionId: decodeOpaqueId(row.partition_id, "PartitionId"),
      artifactId: talkArtifact(callId),
    });
    const { request, answer, requestSha256 } = JSON.parse(
      new TextDecoder().decode(content.bytes),
    ) as { request: TalkRequest; answer: unknown; requestSha256: string };
    if (
      content.ref.privacyClass !== row.input_privacy_class ||
      requestSha256 !== row.evidence.requestSha256
    )
      throw new Error("Talk evidence mismatch");
    const { attempts, costMicrousd } = row.evidence;
    const served = attempts.at(-1);
    const total = (key: "inputTokens" | "outputTokens" | "latencyMs") =>
      attempts.reduce<number | null>(
        (sum, a) => (a[key] === null ? sum : (sum ?? 0) + a[key]),
        null,
      );
    return {
      feature,
      runId: row.run_id,
      request,
      original: {
        answer,
        model: served?.responseModel ?? served?.model ?? null,
        tokens: { inputTokens: total("inputTokens"), outputTokens: total("outputTokens") },
        costMicrousd,
        latencyMs: total("latencyMs"),
      },
    };
  } catch (error) {
    if (error instanceof ArtifactNotFoundError || error instanceof ArtifactTombstonedError)
      return null;
    throw error;
  }
}
