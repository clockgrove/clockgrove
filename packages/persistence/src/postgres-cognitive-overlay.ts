/**
 * The immutable fork cut is the only source of inherited cognition. Local sequences start at one;
 * the read stream places them after the actor's pinned parent head without copying either stream.
 * Keep these CTEs inside the caller's authorized transaction so ordinary cognition RLS still applies.
 */
export const COGNITIVE_HEADS_CTE = `
  cognitive_cut AS (
    SELECT parent_timeline_id, manifest
      FROM clockgrove.fork_manifests
     WHERE tenant_id = $1 AND world_id = $2 AND branch_timeline_id = $3
  ),
  cognitive_heads AS (
    SELECT head->>'actorId' AS actor_id, (head->>'actorSequence')::bigint AS actor_sequence
      FROM cognitive_cut, jsonb_array_elements(manifest->'cognitiveHeads') AS head
  )`;

export const COGNITIVE_OVERLAY_CTE = `${COGNITIVE_HEADS_CTE},
  cognitive_overlay AS NOT MATERIALIZED (
    SELECT event.*, event.actor_sequence + coalesce(head.actor_sequence, 0) AS read_sequence
      FROM clockgrove.cognitive_events event
      LEFT JOIN cognitive_heads head ON head.actor_id = event.actor_id
     WHERE event.tenant_id = $1 AND event.world_id = $2 AND event.timeline_id = $3
    UNION ALL
    SELECT event.*, event.actor_sequence AS read_sequence
      FROM clockgrove.cognitive_events event
      JOIN cognitive_cut cut ON cut.parent_timeline_id = event.timeline_id
      JOIN cognitive_heads head ON head.actor_id = event.actor_id
     WHERE event.tenant_id = $1 AND event.world_id = $2
       AND event.actor_sequence <= head.actor_sequence
  )`;
