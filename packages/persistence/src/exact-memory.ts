import { planQuestion } from "@clockgrove/application";
import {
  ACTOR_MEMORY_CANDIDATE_LIMIT,
  type ActorDisclosure,
  GUEST_TALK_ID_PREFIX,
} from "@clockgrove/contracts";
import type { PostgreSqlClient } from "./postgres-transaction.js";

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
    // The index names the proposition. Include its report in disclosure checks before admission.
    const result = await client.query(
      `WITH reports AS (
         SELECT i.* FROM clockgrove.actor_memory_matches($1,$2,'plan') AS m
         JOIN clockgrove.cognitive_search AS i ON i.tenant_id=$1 AND i.event_id=m.event_id
         WHERE i.source_kind='belief' AND i.content LIKE 'belief plan:% plan %'
         ORDER BY i.actor_sequence DESC, i.event_id LIMIT $3
       )
       SELECT i.source_kind, i.source_id, i.revision, 'actor' AS scope, i.byte_length,
              i.source_hash, NULL AS chunk_ordinal, 0 AS rank, 0 AS relationship,
              concat_ws(' ', i.content, g.belief#>>'{plan,who}', g.belief#>>'{plan,what}',
                g.belief#>>'{plan,placeId}', g.belief#>>'{plan,tellerId}') AS disclosure_text
         FROM reports AS i
         CROSS JOIN LATERAL clockgrove.actor_memory_grounds($1,$2,ARRAY[i.source_id],ARRAY[i.revision]) AS g
        WHERE $4::text IS NULL
           OR lower(g.belief#>>'{plan,who}')=$4 OR lower(g.belief#>>'{plan,what}')=$4
        ORDER BY i.actor_sequence DESC, i.event_id`,
      [tenantId, sessionId, ACTOR_MEMORY_CANDIDATE_LIMIT, outcomeOf ?? null],
    );
    if (result.rows.length || !outcomeOf) return result.rows as Record<string, unknown>[];
  }
  const tokens = query.split(/\s+/u).filter(Boolean);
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
  if (!candidates.length) {
    const stripped = tokens.map((token) => token.replace(/^[\p{P}]+|[\p{P}]+$/gu, ""));
    if (stripped.some((token, index) => token && token !== tokens[index]))
      candidates = await lookup(stripped.filter(Boolean));
  }
  return candidates.some((row) => row.withheld_by == null) ? candidates : [];
}
