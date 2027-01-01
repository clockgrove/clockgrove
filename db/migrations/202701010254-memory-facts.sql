-- A readable search row's facts and its own witness-gated recall, in one batch.
CREATE FUNCTION clockgrove.actor_memory_facts(t text, sid text, ids text[], historical boolean)
RETURNS TABLE(event_id text, facts jsonb, recall jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, clockgrove AS $$
  WITH readable AS MATERIALIZED (
    SELECT i.event_id, i.timeline_id, i.source_id,
      CASE i.source_kind
        WHEN 'episode' THEN jsonb_build_object(
          'type', c.payload->'sourceEventType', 'participants', c.payload->'participants', 'spaceId', c.payload#>'{place,spaceId}')
        WHEN 'belief' THEN jsonb_strip_nulls(jsonb_build_object(
          'proposition', c.payload->'proposition', 'deed', c.payload->'deed',
          'confidence', c.payload->'confidence', 'status', c.payload->'status'))
      END AS facts
    FROM clockgrove.actor_memory_scope(t, sid, historical) s
    JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.world_id=s.world_id
      AND i.timeline_id=s.timeline_id AND i.actor_id=s.actor_id AND i.actor_sequence<=s.through_sequence
    JOIN clockgrove.cognitive_events c ON (c.tenant_id,c.world_id,c.timeline_id,c.actor_id,c.event_id)
      = (i.tenant_id,i.world_id,i.timeline_id,i.actor_id,i.event_id)
    WHERE i.event_id=ANY(ids) AND i.source_kind IN ('episode','belief')
      AND (clockgrove.runtime_actor_memory_reader(t, i.world_id, i.timeline_id, i.actor_id, i.actor_sequence)
        OR clockgrove.runtime_can_access(t, 'private_cognition')
        -- After death an evidence reader gets only the exact included revisions in a
        -- readable manifest, as in cognitive_search_manifest_reader and actor_memory_recall.
        OR historical AND clockgrove.runtime_can_access(t,'operator_evidence') AND EXISTS (
          SELECT 1 FROM clockgrove.context_manifests m
          WHERE m.tenant_id=t AND m.session_id=sid AND m.actor_id=i.actor_id AND m.world_id=i.world_id
            AND m.entries @> jsonb_build_array(jsonb_build_object('decision','included',
              'source',i.source_kind,'sourceId',i.source_id,'version',i.revision,'sourceHash',i.source_hash))
            AND NOT jsonb_path_exists(m.entries, '$[*].rank.relationship ? (@ > 0)')
            AND clockgrove.manifest_sources_readable(t,m.world_id,m.timeline_id,m.space_id,m.entries)))
  ), episodes AS MATERIALIZED (
    SELECT a.* FROM (SELECT array_agg(source_id) AS ids FROM readable
                     WHERE facts ? 'type' HAVING count(*)>0) batch
    CROSS JOIN LATERAL clockgrove.actor_memory_recall(t,sid,batch.ids,historical) a
  ), recognized AS (
    SELECT r.timeline_id, r.event_id, person.id
    FROM readable r CROSS JOIN LATERAL jsonb_array_elements_text(r.facts->'participants') person(id)
    UNION ALL
    SELECT timeline_id, event_id, facts#>>path
    FROM readable CROSS JOIN (VALUES ('{deed,doer,personId}'::text[]), ('{deed,ownerId}'),
      ('{deed,tellerId}'), ('{proposition,subject}'), ('{proposition,object}')) AS fields(path)
    WHERE facts ? 'proposition'
    UNION ALL
    -- The maker of a sound and the examiner are not episode participants.
    -- Reuse the witness gates rather than reading raw journal attribution.
    SELECT r.timeline_id, r.event_id, a.source->>'speakerPersonaId'
    FROM episodes a JOIN readable r USING(source_id)
    WHERE r.facts->>'type' IN ('visitor.examined','visitor.sound')
      AND a.perception->>'detailLevel'='full'
  ), labels AS (
    SELECT p.event_id, jsonb_object_agg(p.id, field#>>'{1,1}') AS visitors
    FROM recognized p JOIN clockgrove.partition_state_rows b ON b.tenant_id=t
      AND b.timeline_id=p.timeline_id AND b.collection='visitor'
      AND CASE WHEN b.collection='visitor' THEN b.row_key::jsonb->>2 END=p.id
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN b.collection='visitor' THEN b.value->1 END) field
    WHERE field->>0='playerName'
    GROUP BY p.event_id
  )
  SELECT r.event_id, r.facts || jsonb_build_object('visitors',coalesce(l.visitors,'{}'::jsonb)), to_jsonb(a)
  FROM readable r LEFT JOIN labels l USING(event_id) LEFT JOIN episodes a USING(source_id)
$$;
REVOKE ALL ON FUNCTION clockgrove.actor_memory_facts(text,text,text[],boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.actor_memory_facts(text,text,text[],boolean) TO clockgrove_runtime;
