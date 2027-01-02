/** A live undo can free a parent sequence for a different event. Prefer the
 * archived original even when looking up the replacement by its new ID. */
export const cutEventsCte = (timeline: string) => `
  archived AS MATERIALIZED (
    SELECT * FROM clockgrove.fork_archived_cognition($1,$2,${timeline})
  ),
  cut_events AS NOT MATERIALIZED (
    SELECT e.* FROM clockgrove.cognitive_events e
     WHERE NOT EXISTS (SELECT FROM archived a
       WHERE (a.tenant_id,a.timeline_id,a.actor_id,a.actor_sequence) =
             (e.tenant_id,e.timeline_id,e.actor_id,e.actor_sequence))
    UNION ALL SELECT * FROM archived
  )`;

/**
 * The immutable fork cut is the only source of inherited cognition. Local sequences start at one;
 * the read stream places them after the actor's pinned parent head without copying either stream.
 * Keep these CTEs inside the caller's authorized transaction so ordinary cognition RLS still applies.
 */
export const COGNITIVE_OVERLAY_CTE = `
  ${cutEventsCte("$3")},
  cognitive_cut AS (
    SELECT parent_timeline_id, manifest
      FROM clockgrove.fork_manifests
     WHERE tenant_id = $1 AND world_id = $2 AND branch_timeline_id = $3
  ),
  cognitive_heads AS (
    SELECT head->>'actorId' AS actor_id, (head->>'actorSequence')::bigint AS actor_sequence
      FROM cognitive_cut, jsonb_array_elements(manifest->'cognitiveHeads') AS head
  ),
  cognitive_overlay AS NOT MATERIALIZED (
    SELECT event.*, event.actor_sequence + coalesce(head.actor_sequence, 0) AS read_sequence
      FROM clockgrove.cognitive_events event
      LEFT JOIN cognitive_heads head ON head.actor_id = event.actor_id
     WHERE event.tenant_id = $1 AND event.world_id = $2 AND event.timeline_id = $3
    UNION ALL
    SELECT event.*, event.actor_sequence AS read_sequence
      FROM cut_events event
      JOIN cognitive_cut cut ON cut.parent_timeline_id = event.timeline_id
      JOIN cognitive_heads head ON head.actor_id = event.actor_id
     WHERE event.tenant_id = $1 AND event.world_id = $2
       AND event.actor_sequence <= head.actor_sequence
  )`;

/**
 * The rows of `cognitive_overlay` whose event ID is in the SQL array `ids`, as `named_events`. Each is found by primary
 * key and judged after: given the world or actor too, the planner may read their whole stream instead.
 */
export const namedCognitiveEventsCte = (ids: string) => `${COGNITIVE_OVERLAY_CTE},
  named AS MATERIALIZED (
    SELECT * FROM cut_events WHERE tenant_id = $1 AND event_id = ANY (${ids})
  ),
  named_events AS (
    SELECT named.*, named.actor_sequence
             + CASE WHEN named.timeline_id = $3 THEN coalesce(head.actor_sequence, 0) ELSE 0 END
             AS read_sequence
      FROM named LEFT JOIN cognitive_heads head ON head.actor_id = named.actor_id
     WHERE named.world_id = $2
       AND (named.timeline_id = $3
         OR (named.timeline_id = (SELECT parent_timeline_id FROM cognitive_cut)
           AND named.actor_sequence <= head.actor_sequence))
  )`;
