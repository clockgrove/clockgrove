import { type ConversationParticipant, planQuestion } from "@clockgrove/application";
import {
  ACTOR_MEMORY_CANDIDATE_LIMIT,
  type ActorDisclosure,
  GUEST_TALK_ID_PREFIX,
} from "@clockgrove/contracts";
import { authorizedRead, type PostgreSqlClient } from "./postgres-transaction.js";

// The index names the proposition. Include its report in disclosure checks before admission.
function planReports(tenant: string, session: string, subject: string) {
  return `WITH reports AS (
         SELECT i.* FROM clockgrove.actor_memory_matches(${tenant},${session},'plan') AS m
         JOIN clockgrove.cognitive_search AS i ON i.tenant_id=${tenant} AND i.event_id=m.event_id
         WHERE i.source_kind='belief' AND i.content LIKE 'belief plan:% plan %'
         ORDER BY i.actor_sequence DESC, i.event_id LIMIT ${ACTOR_MEMORY_CANDIDATE_LIMIT}
       )
       SELECT i.source_kind, i.source_id, i.revision, 'actor' AS scope, i.byte_length,
              i.source_hash, NULL AS chunk_ordinal, 0 AS rank, 0 AS relationship,
              concat_ws(' ', i.content, g.belief#>>'{plan,who}', g.belief#>>'{plan,what}',
                g.belief#>>'{plan,placeId}', g.belief#>>'{plan,tellerId}') AS disclosure_text
         FROM reports AS i
         CROSS JOIN LATERAL clockgrove.actor_memory_grounds(${tenant},${session},ARRAY[i.source_id],ARRAY[i.revision]) AS g
        WHERE ${subject}::text IS NULL
           OR lower(g.belief#>>'{plan,who}')=${subject} OR lower(g.belief#>>'{plan,what}')=${subject}
        ORDER BY i.actor_sequence DESC, i.event_id`;
}

export async function exactMemoryRows(
  client: PostgreSqlClient,
  tenantId: string,
  sessionId: string,
  query: string,
  scopes: readonly string[],
  disclosure?: ActorDisclosure,
  messageId?: string,
): Promise<Record<string, unknown>[]> {
  if (!scopes.includes("actor")) return [];
  const question = messageId?.startsWith(GUEST_TALK_ID_PREFIX) ? planQuestion(query) : undefined;
  if (question) {
    // How something went may be about anything. Without a plan by that name it is an ordinary question.
    const outcomeOf = question.upcoming ? undefined : question.subject;
    const result = await client.query(planReports("$1", "$2", "$3"), [
      tenantId,
      sessionId,
      outcomeOf ?? null,
    ]);
    if (result.rows.length || !outcomeOf) return result.rows as Record<string, unknown>[];
  }
  const { tokens, stripped } = lookupTokens(query);
  if (!tokens.length) return [];
  const lookup = async (words: string[]) => {
    const result = await client.query(
      "SELECT clockgrove.turn_exact_candidates($1,$2,$3::text[],$4::jsonb) AS candidates",
      [tenantId, sessionId, words, JSON.stringify(disclosure?.withhold ?? [])],
    );
    return (result.rows[0] as { candidates: Record<string, unknown>[] }).candidates;
  };
  // Punctuation may belong to an identifier or label. Only retry a complete miss.
  let candidates = await lookup(tokens);
  if (!candidates.length && stripped) candidates = await lookup(stripped);
  return candidates.some((row) => row.withheld_by == null) ? candidates : [];
}

function lookupTokens(query: string) {
  const tokens = query.split(/\s+/u).filter(Boolean);
  const stripped = tokens.map((token) => token.replace(/^[\p{P}]+|[\p{P}]+$/gu, ""));
  return {
    tokens,
    stripped: stripped.some((token, index) => token && token !== tokens[index])
      ? stripped.filter(Boolean)
      : undefined,
  };
}

type Row = Record<string, unknown>;
export interface GuestRanking {
  epoch: string;
  access: string | null;
  deadline: number;
  exact: Row[];
  lexical: Row[];
  material: GuestMaterial | null;
}

export interface GuestMaterial {
  facts: Row[];
  grounds: Row[];
  policy: { entities?: Row[]; spaces?: Row[] } | null;
}

/** A bounded read-only snapshot. The fiber and its recall allowance belong to begin. */
export async function guestRanking(
  client: PostgreSqlClient,
  participant: ConversationParticipant,
  worldId: string,
  sessionId: string,
  query: string,
  deadline: number,
  disclosure?: ActorDisclosure,
): Promise<GuestRanking> {
  const { tokens, stripped } = lookupTokens(query);
  const scopes = (["actor", "space", "world"] as const).filter(
    (scope) => !disclosure?.retrievalScopes || disclosure.retrievalScopes.includes(scope),
  );
  const question = scopes.includes("actor") ? planQuestion(query) : undefined;
  const subject = question?.upcoming ? undefined : question?.subject;
  const { rows } = await authorizedRead(
    client,
    participant,
    `
    WITH access AS MATERIALIZED (
      SELECT clockgrove.prompt_epoch(caller.tenant,$1)::text AS epoch,
             clockgrove.actor_memory_access(caller.tenant,$2) AS allowed
    ), plans AS MATERIALIZED (
      SELECT ${
        question
          ? `CASE WHEN allowed='readable' THEN (
        SELECT coalesce(jsonb_agg(to_jsonb(report)),'[]'::jsonb)
        FROM (${planReports("caller.tenant", "$2", "$8")}) report
      ) ELSE '[]'::jsonb END`
          : "'[]'::jsonb"
      } AS reports FROM access
    ), literal AS MATERIALIZED (
      SELECT CASE WHEN allowed='readable' AND 'actor'=ANY($3::text[]) AND cardinality($4::text[])>0
        THEN clockgrove.turn_exact_candidates(caller.tenant,$2,$4,$6::jsonb) ELSE '[]'::jsonb END AS hits
      FROM access
    ), matches AS MATERIALIZED (
      SELECT CASE WHEN hits='[]' AND $5::text[] IS NOT NULL AND allowed='readable' AND 'actor'=ANY($3)
        THEN clockgrove.turn_exact_candidates(caller.tenant,$2,$5,$6) ELSE hits END AS hits
      FROM literal,access
    ), preferred AS MATERIALIZED (
      SELECT CASE WHEN reports<>'[]' OR ${question && !subject ? "true" : "false"} THEN reports
        WHEN EXISTS (SELECT FROM jsonb_array_elements(hits) h WHERE h->>'withheld_by' IS NULL)
        THEN hits ELSE '[]'::jsonb END AS exact FROM matches,plans
    ), ranked AS MATERIALIZED (
      SELECT epoch,allowed AS access,exact,
      CASE WHEN allowed='readable' AND exact='[]' THEN (
        SELECT coalesce(jsonb_agg(item ORDER BY scope_order,item_order),'[]'::jsonb)
        FROM unnest($3::text[]) WITH ORDINALITY AS scopes(scope,scope_order)
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN scope='actor' AND $6::jsonb<>'[]'
            THEN clockgrove.turn_vector_candidates(caller.tenant,$2,scope,$7,NULL,NULL,NULL,$6)
            ELSE clockgrove.turn_retrieval_candidates(caller.tenant,$2,scope,$7) END
        ) WITH ORDINALITY AS candidates(item,item_order)
      ) ELSE '[]'::jsonb END AS lexical
    FROM access,preferred), wanted AS MATERIALIZED (
      SELECT hit.* FROM ranked CROSS JOIN LATERAL jsonb_to_recordset(exact || lexical)
        AS hit(source_kind text, source_id text, revision integer, source_hash text)
      WHERE ranked.access='readable' AND $6::jsonb='[]'
    ), matched AS MATERIALIZED (
      SELECT i.event_id,i.source_kind,i.source_id,i.revision
      FROM wanted JOIN clockgrove.cognitive_search i USING(source_kind,source_id,revision,source_hash)
      JOIN clockgrove.actor_memory_scope(caller.tenant,$2,false) s
        ON i.tenant_id=caller.tenant AND i.world_id=s.world_id AND i.timeline_id=s.timeline_id
        AND i.actor_id=s.actor_id AND i.actor_sequence<=s.through_sequence
      WHERE i.source_kind IN ('episode','belief')
    )
    SELECT ranked.*, CASE WHEN EXISTS (SELECT FROM wanted)
        AND NOT EXISTS (SELECT FROM wanted WHERE source_kind='source')
      THEN jsonb_build_object(
        'facts',ARRAY(SELECT to_jsonb(m)||jsonb_build_object('recall',f.recall,'facts',f.facts)
          FROM matched m LEFT JOIN clockgrove.actor_memory_facts(caller.tenant,$2,
            ARRAY(SELECT event_id FROM matched),false) f USING(event_id)),
        'grounds',ARRAY(SELECT to_jsonb(g) FROM (
          SELECT array_agg(source_id ORDER BY event_id) ids,array_agg(revision ORDER BY event_id) revisions
          FROM matched WHERE source_kind='belief'
        ) b CROSS JOIN LATERAL clockgrove.actor_memory_grounds(caller.tenant,$2,b.ids,b.revisions) g
          WHERE b.ids IS NOT NULL),
        'policy',(SELECT decoded.policy FROM clockgrove.conversation_sessions s
          JOIN clockgrove_birth.pack_installations i USING(tenant_id,world_id)
          JOIN clockgrove_birth.pack_artifact_resources r USING(tenant_id,pack_id,pack_version)
          CROSS JOIN LATERAL (SELECT convert_from(r.content,'UTF8')::jsonb AS policy) decoded
          WHERE s.tenant_id=caller.tenant AND s.session_id=$2 AND r.resource_kind='policies'
          AND decoded.policy->>'type'='clockgrove.visitor-policy' LIMIT 1)
      ) END AS material FROM ranked`,
    [
      worldId,
      sessionId,
      scopes,
      tokens,
      stripped ?? null,
      JSON.stringify(disclosure?.withhold ?? []),
      query,
      ...(question ? [subject ?? null] : []),
    ],
  );
  return { ...(rows[0] as Omit<GuestRanking, "deadline">), deadline };
}
