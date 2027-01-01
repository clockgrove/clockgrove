import {
  AuthorizationRefusedError,
  InspectorRateLimitedError,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import type { BrowserScope } from "@clockgrove/contracts";
import {
  joinsWorldCommandGroup,
  type PostgreSqlClient,
  withClientTransaction,
} from "./postgres-transaction.js";

export async function configureReferee(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: string | BrowserScope,
  settings: { readonly enabled: boolean; readonly limitMicrousd: number },
): Promise<void> {
  if (
    authorization.callerKind !== "person" ||
    authorization.authentication?.method !== "issuer-token"
  )
    throw new AuthorizationRefusedError("Referee configuration requires a person.");
  if (
    typeof settings.enabled !== "boolean" ||
    !Number.isSafeInteger(settings.limitMicrousd) ||
    settings.limitMicrousd < 0
  )
    throw new RangeError("Invalid referee settings.");
  await withClientTransaction(client, { authorization }, async () => {
    await client.query("SELECT clockgrove.configure_referee($1,$2,$3,$4)", [
      authorization.tenantId,
      typeof scope === "string" ? scope : scope.worldId,
      settings.enabled,
      settings.limitMicrousd,
    ]);
    if (typeof scope !== "string")
      await client.query(
        "SELECT clockgrove.record_inspector_access($1,$2,$3,NULL,'allow','served','usage-budget','referee')",
        [scope.worldId, scope.timelineId, scope.spaceId],
      );
  }).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === "CG013") throw new InspectorRateLimitedError();
    throw error;
  });
}

export interface RefereeVisitor {
  readonly worldId: string;
  readonly timelineId: string;
  readonly partitionId: string;
  readonly spaceId: string;
  readonly worldMembershipId: string;
  readonly personaId: string;
}

export interface WordHistory {
  warning?: {
    commandId: string;
    hash: string;
    prepared: unknown;
    answer: import("@clockgrove/application").RefereeAnswer;
  };
  previous?: { act: Readonly<Record<string, unknown>>; words: string | null };
  question?: { command_id: string; names: string[]; words: string | null };
}

// Both the initial route and a standalone referee read under the visitor's own role.
// Only the latest ask can supply words, and a retry skips its own earlier asks.
const previousSql = `WITH last_act AS (
       SELECT command_id, event_type, payload
       FROM clockgrove.journal_events events
       WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
         AND partition_id=visit.partition AND space_id=visit.space
         AND NOT EXISTS (SELECT FROM clockgrove.taken_back gone
           WHERE (gone.tenant_id,gone.timeline_id,gone.partition_id)=($1,$3,visit.partition)
             AND gone.after_sequence < events.partition_sequence
             AND gone.through_sequence >= events.partition_sequence)
         AND principal_id=clockgrove.runtime_principal_id()
         AND attribution->>'worldMembershipId'=visit.membership AND attribution->>'personaId'=visit.persona
         AND (event_type LIKE 'visitor.%' OR (event_type='VisitorSpeech' AND NOT payload ? 'speakerActorId')
           OR (event_type='VisitorTransition' AND payload->>'kind'='moved'))
       ORDER BY partition_sequence DESC LIMIT 1
     )
     SELECT coalesce(d.inputs#>'{referee,chosen}', d.inputs#>'{referee,interpreted}',
       jsonb_strip_nulls(jsonb_build_object(
         'to', coalesce(e.payload->>'recipientActorId', e.payload#>>'{dialogue,residentId}', e.payload->>'recipientPersonaId'),
         'kind', CASE WHEN e.event_type='VisitorSpeech' AND e.payload->>'kind'='say'
                       AND e.payload#>>'{dialogue,residentId}' IS NOT NULL THEN 'talk'
                 ELSE coalesce(e.payload#>>'{action,kind}', e.payload#>>'{fact,action}', e.payload->>'kind', e.event_type) END,
         'objectId', coalesce(e.payload#>>'{action,objectId}',e.payload#>>'{fact,objectId}',e.payload->>'objectId'),
         'plotId', e.payload#>>'{fact,plotId}', 'target', e.payload#>>'{action,target}',
         'targetId', e.payload->>'targetId', 'toolId', e.payload->>'toolId',
         'exit', e.payload->>'exit', 'spaceId', e.payload->>'spaceId'))) AS act,
       coalesce(a.words, CASE WHEN e.event_type='VisitorSpeech' AND d.command_id IS NULL
                              THEN e.payload->>'text' END) AS words
     FROM last_act e
     LEFT JOIN clockgrove.authority_decisions d ON d.tenant_id=$1 AND d.world_id=$2 AND d.timeline_id=$3
       AND d.command_id=regexp_replace(e.command_id, ':act$', '')
       AND d.inputs ? 'referee' AND d.inputs->>'principalId'=clockgrove.runtime_principal_id()
     LEFT JOIN clockgrove.player_attempt_words a ON a.tenant_id=d.tenant_id AND a.command_id=d.command_id
       AND a.principal_id=clockgrove.runtime_principal_id()`;
const questionSql = `WITH latest AS (
        SELECT d.command_id, d.inputs#>'{referee,clarification}' AS names, r.committed_at
        FROM clockgrove.command_receipts r
        JOIN clockgrove.authority_decisions d USING (tenant_id, command_id, authority_decision_id)
        WHERE d.tenant_id=$1 AND d.world_id=$2 AND d.timeline_id=$3
          AND r.referee_dispatch#>>'{route,partitionId}'=visit.partition AND r.routed_space_id=visit.space
          AND r.attribution->>'worldMembershipId'=visit.membership AND r.attribution->>'personaId'=visit.persona
          AND r.attribution->>'principalId'=clockgrove.runtime_principal_id()
          AND d.inputs ? 'referee'
          AND d.command_id <> ALL(visit.earlier::text[])
        ORDER BY r.committed_at DESC, r.command_id DESC LIMIT 1
      )
      SELECT l.command_id, l.names, a.words FROM latest l
      LEFT JOIN clockgrove.player_attempt_words a ON a.tenant_id=$1 AND a.command_id=l.command_id
        AND a.principal_id=clockgrove.runtime_principal_id()
      WHERE l.names IS NOT NULL AND NOT EXISTS (
        SELECT FROM clockgrove.undo_lines u WHERE u.tenant_id=$1 AND u.timeline_id=$3 AND u.line>0
        AND EXISTS (SELECT FROM generate_series(1, cardinality(u.out_of_play), 2) AS bounds(i)
          WHERE tstzrange(u.out_of_play[i],u.out_of_play[i+1], '[)') @> l.committed_at)
      )`;

/** A confirmed pick reuses the warning receipt under the same caller as the act. */
export function wordWarningSql(commandId: "$11" | "$12") {
  return `SELECT jsonb_build_object('commandId',command_id,'hash',result#>>'{value,refusal,actHash}',
      'prepared',referee_dispatch->'prepared','answer',referee_answer)
    FROM clockgrove.command_receipts
    WHERE tenant_id=$1 AND command_id=${commandId} AND status='rejected'
      AND target_address->>'worldId'=$2 AND target_address->>'timelineId'=$3
      AND attribution->>'principalId'=clockgrove.runtime_principal_id()
      AND result#>>'{value,refusal,code}'='confirmation-required'
      AND referee_dispatch->'prepared' IS NOT NULL AND referee_answer IS NOT NULL`;
}

export const wordHistorySql = `SELECT jsonb_build_object(
  'warning', (${wordWarningSql("$11")}),
  'previous', (SELECT to_jsonb(p) FROM (${previousSql}) p),
  'question', (SELECT to_jsonb(q) FROM (${questionSql}) q))
  FROM (SELECT head.partition_id AS partition, $4::text AS space,
    $9::text AS membership, $10::text AS persona, ARRAY[]::text[] AS earlier) visit`;

/** The last act in this visit, excluding other participants' replies and erased writing. */
export async function previousVisitorAct(
  client: PostgreSqlClient,
  tenantId: string,
  visitor: RefereeVisitor,
) {
  const { rows } = await client.query(
    `SELECT p.* FROM (SELECT $4::text AS partition,$5::text AS space,$6::text AS membership,$7::text AS persona) visit,
      LATERAL (${previousSql}) p`,
    [
      tenantId,
      visitor.worldId,
      visitor.timelineId,
      visitor.partitionId,
      visitor.spaceId,
      visitor.worldMembershipId,
      visitor.personaId,
    ],
  );
  return rows[0] as WordHistory["previous"];
}

export async function clarificationWords(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  visitor: RefereeVisitor,
  label: string,
  pending?: { commandId: string; words: string },
  earlierAsks: readonly string[] = [],
  history?: WordHistory,
) {
  const row =
    history && !earlierAsks.length
      ? history.question
      : await withClientTransaction(
          client,
          { authorization, begin: "BEGIN READ ONLY" },
          async () => {
            const { rows } = await client.query(
              `SELECT q.* FROM (SELECT $4::text AS partition,$5::text AS space,$6::text AS membership,
          $7::text AS persona,$8::text[] AS earlier) visit, LATERAL (${questionSql}) q`,
              [
                authorization.tenantId,
                visitor.worldId,
                visitor.timelineId,
                visitor.partitionId,
                visitor.spaceId,
                visitor.worldMembershipId,
                visitor.personaId,
                earlierAsks,
              ],
            );
            return rows[0] as WordHistory["question"];
          },
        );
  if (!row?.names?.includes(label)) return undefined;
  // A withheld sentence lost with its worker must be asked for again.
  return row.words ?? (pending?.commandId === row.command_id ? pending.words : null);
}

/** Commit the gateway ceiling before dispatch. Even an interrupted call consumes its ceiling. */
export async function reserveRefereeModelCall(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  visitor: RefereeVisitor,
  ceilingMicrousd: number,
): Promise<boolean> {
  return (
    (await reserveRefereeModelCallResult(client, authorization, visitor, ceilingMicrousd)) ===
    "admitted"
  );
}

export async function reserveRefereeModelCallResult(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  visitor: RefereeVisitor,
  ceilingMicrousd: number,
): Promise<"admitted" | "referee-off" | "referee-budget" | "unavailable"> {
  if (
    authorization.callerKind !== "person" ||
    authorization.authentication?.method !== "issuer-token" ||
    !Number.isSafeInteger(ceilingMicrousd) ||
    ceilingMicrousd <= 0
  )
    return "unavailable";
  if (joinsWorldCommandGroup(client))
    throw new Error("a referee reservation must commit on its own client");
  return withClientTransaction(client, { authorization }, async () => {
    const { rows } = await client.query(
      "SELECT clockgrove.reserve_referee_model_call_result($1,$2,$3,$4,$5,$6,$7,$8) AS result",
      [
        authorization.tenantId,
        visitor.worldId,
        visitor.timelineId,
        visitor.partitionId,
        visitor.spaceId,
        visitor.worldMembershipId,
        visitor.personaId,
        ceilingMicrousd,
      ],
    );
    const result = (rows[0] as { result: unknown } | undefined)?.result;
    return result === "admitted" || result === "referee-off" || result === "referee-budget"
      ? result
      : "unavailable";
  });
}
