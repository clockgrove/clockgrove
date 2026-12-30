-- One posting per distinct perceived subject, plus place and recent history.
-- No text of a recalled utterance, handling target id or unobserved attribution.
CREATE TABLE clockgrove.resident_recall (
  tenant_id text NOT NULL, world_id text NOT NULL, timeline_id text NOT NULL,
  actor_id text NOT NULL, subject text NOT NULL, actor_sequence bigint NOT NULL,
  event_id text NOT NULL, episode_id text NOT NULL,
  PRIMARY KEY (tenant_id,world_id,timeline_id,actor_id,subject,actor_sequence,event_id,episode_id),
  FOREIGN KEY (tenant_id,event_id) REFERENCES clockgrove.cognitive_events(tenant_id,event_id) ON DELETE CASCADE
);
CREATE INDEX resident_recall_event ON clockgrove.resident_recall (tenant_id,event_id);
-- RLS prevents pushing a JSON payload extraction into the index condition.
-- Project the episode id so each eligibility check probes only its own marks.
CREATE INDEX resident_recall_inaccessible ON clockgrove.resident_recall
  (tenant_id,world_id,actor_id,episode_id,timeline_id,actor_sequence) WHERE subject='inaccessible';
ALTER TABLE clockgrove.resident_recall ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.resident_recall FORCE ROW LEVEL SECURITY;
CREATE POLICY resident_recall_reader ON clockgrove.resident_recall FOR SELECT USING (
  clockgrove.runtime_can_access(tenant_id,'private_cognition') AND (
    clockgrove.runtime_principal_id()='system:world:'||world_id
    OR (world_id,timeline_id) IN (SELECT r.world_id,r.timeline_id FROM clockgrove.runtime_private_timelines() r)
    OR (world_id,timeline_id,actor_id) IN (SELECT r.world_id,r.timeline_id,r.actor_id FROM clockgrove.runtime_private_actors() r)));
GRANT SELECT ON clockgrove.resident_recall TO clockgrove_runtime;

-- Keep this ordered LIMIT separate from join cardinality estimates. A lateral
-- join directly to the postings can bitmap-scan and sort the whole 'recent' key.
CREATE FUNCTION clockgrove.resident_page(t text,w text,tl text,who text,topic text,through bigint,n integer,
  ceilings jsonb DEFAULT '[]'::jsonb)
RETURNS TABLE(event_id text,actor_sequence bigint)
LANGUAGE sql STABLE STRICT ROWS 64
SET search_path TO pg_catalog,clockgrove AS $$
    SELECT r.event_id,r.actor_sequence FROM clockgrove.resident_recall r
    WHERE r.tenant_id=$1 AND r.world_id=$2 AND r.timeline_id=$3 AND r.actor_id=$4
      AND r.subject=$5 AND r.actor_sequence<=$6
      AND ((SELECT clockgrove.media_epoch($1,$2))=0 OR NOT clockgrove.about_erased_media($1,$2,r.event_id))
      -- A child can forget an inherited episode. Check all visible timeline
      -- prefixes before counting the posting, including the local decision case.
      AND NOT EXISTS (
        SELECT FROM jsonb_array_elements(CASE WHEN $8='[]'::jsonb THEN jsonb_build_array(jsonb_build_array($3,$6)) ELSE $8 END) prefix
        JOIN clockgrove.resident_recall a ON a.tenant_id=$1 AND a.world_id=$2
          AND a.timeline_id=(prefix.value->>0) AND a.actor_id=$4 AND a.actor_sequence<=(prefix.value->>1)::bigint
        WHERE a.subject='inaccessible' AND a.episode_id=r.episode_id OFFSET 0)
    ORDER BY r.actor_sequence DESC LIMIT $7
$$;
REVOKE ALL ON FUNCTION clockgrove.resident_page(text,text,text,text,text,bigint,integer,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.resident_page(text,text,text,text,text,bigint,integer,jsonb) TO clockgrove_runtime;

CREATE INDEX cognitive_events_inaccessible ON clockgrove.cognitive_events
  (tenant_id,world_id,timeline_id,actor_id,(payload->>'episodeId'),actor_sequence)
  WHERE event_type='EpisodeAccessibilityChanged' AND payload->>'accessibility'='inaccessible';

CREATE FUNCTION clockgrove.resident_postings(c clockgrove.cognitive_events)
RETURNS SETOF clockgrove.resident_recall LANGUAGE sql STABLE
SET search_path TO pg_catalog, clockgrove AS $$
  SELECT c.tenant_id,c.world_id,c.timeline_id,c.actor_id,k.subject,c.actor_sequence,c.event_id,c.payload->>'episodeId'
  FROM clockgrove.cognitive_events p
  CROSS JOIN LATERAL (SELECT p.payload->'perceived' AS seen) v
  LEFT JOIN clockgrove.events e ON e.tenant_id=c.tenant_id AND e.world_id=c.world_id
    AND e.timeline_id=c.timeline_id AND e.event_id=c.payload->>'sourceEventId'
    AND e.event_type=c.payload->>'sourceEventType' AND e.privacy_class='public_scene'
    AND e.event_type IN ('VisitorSpeech','visitor.quiet','visitor.sound')
  CROSS JOIN LATERAL (
    SELECT DISTINCT subject FROM unnest(ARRAY[
      'recent', 'space:'||(seen->>'spaceId'),
      CASE c.payload->>'sourceEventType' WHEN 'VisitorTransition' THEN 'passage'
        WHEN 'VisitorSpeech' THEN 'speech' WHEN 'order.told' THEN 'speech' WHEN 'visitor.quiet' THEN 'quiet'
        WHEN 'visitor.commons' THEN CASE WHEN seen ? 'handling' THEN 'handling' ELSE 'speech' END
        ELSE CASE WHEN seen ? 'handling' THEN 'handling' END END,
      'id:'||(seen->>'actorId'), 'id:'||(seen->>'recognizedId'),
      CASE WHEN NOT seen ? 'handling' THEN 'id:'||(seen->>'targetId') END,
      'name:'||(seen#>>'{handling,name}'), 'name:'||(seen#>>'{handling,recipient}'),
      'name:'||(seen#>>'{passage,name}'), 'thing:'||(seen#>>'{handling,thing}'),
      'thing:'||(seen#>>'{handling,tool}'), 'thing:'||(seen#>>'{handling,container}'),
      -- The same recorded recognition gates as actor_memory_recall.
      CASE WHEN p.payload->>'detailLevel'='full' AND
        (e.payload#>'{dialogue,seen}' ? c.actor_id OR
          (e.event_type='visitor.sound' AND e.payload->'saw' ? c.actor_id))
        THEN 'id:'||(e.attribution->>'personaId') END
    ] || ARRAY(SELECT 'id:'||id FROM jsonb_array_elements_text(seen->'actorIds') a(id))) s(subject)
    WHERE subject IS NOT NULL AND subject NOT IN ('name:someone','name:a visitor','thing:something')
  ) k
  WHERE c.event_type='EpisodeRecorded' AND p.tenant_id=c.tenant_id AND p.world_id=c.world_id AND p.timeline_id=c.timeline_id
    AND p.actor_id=c.actor_id AND p.event_type='PerceptionRecorded' AND p.schema_version=2
    AND p.event_id=c.payload#>>'{perceptionIds,0}' AND p.payload->>'sourceEventId'=c.payload->>'sourceEventId'
    AND p.payload->>'sourceEventType'=c.payload->>'sourceEventType'
    AND p.payload#>>'{provenance,ownerActorId}'=c.actor_id AND seen IS NOT NULL
    AND c.payload#>>'{provenance,ownerActorId}'=c.actor_id
  UNION ALL
  SELECT c.tenant_id,c.world_id,c.timeline_id,c.actor_id,'inaccessible',c.actor_sequence,c.event_id,c.payload->>'episodeId'
  WHERE c.event_type='EpisodeAccessibilityChanged' AND c.payload->>'accessibility'='inaccessible'
$$;
REVOKE ALL ON FUNCTION clockgrove.resident_postings(clockgrove.cognitive_events) FROM PUBLIC;

CREATE FUNCTION clockgrove.index_resident_episode() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, clockgrove AS $$
BEGIN
  INSERT INTO clockgrove.resident_recall SELECT * FROM clockgrove.resident_postings(NEW);
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.index_resident_episode() FROM PUBLIC;
CREATE TRIGGER resident_episode AFTER INSERT ON clockgrove.cognitive_events
  FOR EACH ROW WHEN (NEW.event_type='EpisodeRecorded' AND NEW.schema_version=2
    OR NEW.event_type='EpisodeAccessibilityChanged')
  EXECUTE FUNCTION clockgrove.index_resident_episode();

-- Only expose accessible direct episode ids to their current session participant.
-- Each probe stops at the existing live-rendering window, even on a miss.
CREATE FUNCTION clockgrove.resident_window(t text, sid text, q text)
RETURNS TABLE(event_id text, priority integer, actor_sequence bigint, lexical boolean, passage_id text, handling_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, clockgrove AS $$
  WITH scope AS MATERIALIZED (
    SELECT * FROM clockgrove.actor_memory_scope(t,sid)
  ), visitor AS MATERIALIZED (
    SELECT cp.persona_id, s.space_id, b.row_key IS NOT NULL AS present,
      (SELECT field#>>'{1,1}' FROM jsonb_array_elements(b.value->1) field WHERE field->>0='playerName') AS name,
      (SELECT field#>>'{1,1}' FROM jsonb_array_elements(b.value->1) field WHERE field->>0='spaceId') AS room
    FROM clockgrove.conversation_sessions s
    JOIN clockgrove.conversation_participants cp USING (tenant_id,session_id)
    LEFT JOIN clockgrove.partition_state_rows b ON b.tenant_id=t AND b.timeline_id=s.timeline_id
      AND b.partition_id=s.partition_id AND b.collection='visitor'
      AND CASE WHEN b.collection='visitor' THEN b.row_key::jsonb->>2 END=cp.persona_id
    WHERE s.tenant_id=t AND s.session_id=sid AND cp.principal_id=clockgrove.runtime_principal_id()
  ), keys AS MATERIALIZED (
    SELECT k.subject,CASE WHEN v.present THEN k.priority END AS priority FROM visitor v
    CROSS JOIN LATERAL (VALUES
      ('id:'||v.persona_id,0),
      ('name:'||coalesce(v.name,CASE WHEN v.persona_id ~ '^persona-guest-[0-9a-f]{6}' THEN 'Guest '||substr(v.persona_id,15,6) END),0),
      ('space:'||coalesce(v.room,v.space_id),1),
      ('recent',2),('passage',2),('handling',2),('speech',2),('quiet',2)
    ) k(subject,priority)
  ), live AS MATERIALIZED (
    SELECT r.event_id,min(k.priority) AS priority
    FROM scope s CROSS JOIN keys k
    CROSS JOIN LATERAL clockgrove.resident_page(t,s.world_id,s.timeline_id,s.actor_id,
      k.subject,s.through_sequence,512,(SELECT jsonb_agg(jsonb_build_array(timeline_id,through_sequence)) FROM scope)) r
    GROUP BY r.event_id
  )
  SELECT c.event_id,c.priority,i.actor_sequence,false,
         CASE WHEN i.content LIKE 'episode VisitorTransition %' THEN i.source_id END,
         CASE WHEN i.content LIKE ANY(ARRAY['episode visitor.mobility %','episode visitor.commons %',
           'episode visitor.use %','episode visitor.fastening %','episode visitor.brought %']) THEN i.source_id END
    FROM live c
    CROSS JOIN LATERAL (
      SELECT * FROM clockgrove.cognitive_search i WHERE i.tenant_id=t AND i.event_id=c.event_id
        AND i.source_kind='episode' AND i.epistemic='direct' OFFSET 0
    ) i
  UNION ALL
  -- Stored lexemes have their own index and accessibility rules. Look up
  -- recognition by event even when the match predates every live page.
  SELECT m.event_id,focus.priority,i.actor_sequence,true,NULL,NULL
  FROM clockgrove.actor_memory_matches_private(t,sid,q) m
  JOIN clockgrove.cognitive_search i ON i.tenant_id=t AND i.event_id=m.event_id
  CROSS JOIN LATERAL (
    SELECT min(k.priority) AS priority FROM clockgrove.resident_recall r
    JOIN keys k USING (subject) WHERE r.tenant_id=t AND r.event_id=m.event_id
  ) focus
  WHERE q IS NOT NULL
$$;
REVOKE ALL ON FUNCTION clockgrove.resident_window(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.resident_window(text,text,text) TO clockgrove_runtime;

INSERT INTO clockgrove.resident_recall
SELECT r.* FROM clockgrove.cognitive_events c CROSS JOIN LATERAL clockgrove.resident_postings(c) r
WHERE c.event_type='EpisodeRecorded' AND c.schema_version=2 OR c.event_type='EpisodeAccessibilityChanged';

CREATE OR REPLACE FUNCTION clockgrove.actor_memory_candidates(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(source_kind text, source_id text, revision integer, event_id text, content text, byte_length integer, source_hash text, rank integer, relationship integer)
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  -- Search the witness's own labels before ranking. Keep them out of stored content and
  -- bound live perception reads as for heard words, independently of the speech window.
  WITH focused AS MATERIALIZED (
    SELECT * FROM clockgrove.resident_window(row_tenant_id,row_session_id,row_query)
  ), passages AS MATERIALIZED (
    SELECT event_id,passage_id AS source_id FROM focused WHERE passage_id IS NOT NULL
    ORDER BY priority,actor_sequence DESC,event_id LIMIT 512
  ), handled AS MATERIALIZED (
    SELECT event_id,handling_id AS source_id FROM focused WHERE handling_id IS NOT NULL
    ORDER BY priority,actor_sequence DESC,event_id LIMIT 512
  ), handling AS MATERIALIZED (
    -- A pack prefix shared by every room is not evidence of interest in a handled
    -- item. Recalling it would make an unrelated turn subject to media withdrawal.
    SELECT h.event_id, clockgrove.cognitive_search_vector(format('%s %s %s %s %s %s %s %s',
             regexp_replace(r.perception #>> '{perceived,spaceId}', '^.*[.]', ''),
             r.perception #>> '{perceived,handling,act}',
             r.perception #>> '{perceived,handling,name}',
             r.perception #>> '{perceived,handling,thing}',
             r.perception #>> '{perceived,handling,tool}',
             r.perception #>> '{perceived,handling,container}',
             r.perception #>> '{perceived,handling,recipient}',
             CASE WHEN r.perception #>> '{perceived,handling,act}' = 'gave' THEN 'give accepted'
                  WHEN r.perception #>> '{perceived,handling,act}' IN ('showed','passed') THEN 'hidden piece' END)) AS words
      FROM (SELECT array_agg(source_id) AS ids FROM handled HAVING count(*) > 0) batch
      CROSS JOIN LATERAL clockgrove.actor_memory_recall(row_tenant_id, row_session_id, batch.ids) r
      JOIN handled h USING (source_id)
     WHERE r.source_event_type IN ('visitor.mobility', 'visitor.commons', 'visitor.use', 'visitor.fastening', 'visitor.brought')
       AND (r.source_event_type = 'visitor.use' OR r.perception ->> 'modality' = 'sight'
            OR r.perception #>> '{perceived,handling,act}' IN ('showed','passed')) AND r.perception #> '{perceived,handling}' IS NOT NULL
  ), witnessed AS (
    SELECT p.event_id, clockgrove.cognitive_search_vector(format('%s %s %s',
             CASE r.perception #>> '{perceived,passage,direction}'
               WHEN 'arrival' THEN 'arrival arrive' WHEN 'departure' THEN 'departure leave' END,
             r.perception #>> '{perceived,passage,way}',
             CASE WHEN r.perception ->> 'modality' = 'sight'
               THEN r.perception #>> '{perceived,passage,name}' END)) AS words
      FROM (SELECT array_agg(source_id) AS ids FROM passages HAVING count(*) > 0) batch
      CROSS JOIN LATERAL clockgrove.actor_memory_recall(row_tenant_id, row_session_id, batch.ids) r
      JOIN passages p USING (source_id)
     WHERE r.source_event_type = 'VisitorTransition'
    UNION ALL
    SELECT event_id, words FROM handling
  ), heard AS MATERIALIZED (
    SELECT * FROM clockgrove.actor_heard_words(row_tenant_id, row_session_id, row_query)
  ), indexed AS (
    SELECT event_id FROM focused WHERE lexical
    UNION ALL
    SELECT event_id FROM heard
  ), matches AS (
    SELECT event_id, NULL::integer AS passage_rank FROM indexed
     WHERE row_query IS NULL OR NOT EXISTS (SELECT 1 FROM handling h WHERE h.event_id = indexed.event_id)
    UNION ALL
    SELECT event_id, round(ts_rank(words, clockgrove.actor_memory_query(row_query)) * 1000000)::integer
      FROM witnessed WHERE words @@ clockgrove.actor_memory_query(row_query)
  ), selected AS (
  -- Keep lexical rank for admission within each tier. Present the selected
  -- visitor episodes newest first, independently of term frequency.
  SELECT coalesce(focus.priority,2) AS tier,
         CASE WHEN focus.priority IS NOT NULL THEN item.actor_sequence END AS sequence_number,
         item.source_kind, item.source_id, item.revision, item.event_id, item.content,
         item.byte_length, item.source_hash,
         greatest(round(ts_rank(item.search_vector, clockgrove.actor_memory_query(row_query)) * 1000000)::integer,
           heard.rank, match.passage_rank) AS rank,
         coalesce(closeness.rank, 0) AS relationship
    FROM (SELECT event_id, max(passage_rank) AS passage_rank FROM matches GROUP BY event_id) AS match
    LEFT JOIN heard ON heard.event_id = match.event_id
    CROSS JOIN LATERAL (
      SELECT * FROM clockgrove.cognitive_search i
       WHERE i.tenant_id = row_tenant_id AND i.event_id = match.event_id OFFSET 0
    ) item
    LEFT JOIN (SELECT event_id,min(priority) AS priority FROM focused GROUP BY event_id) focus
      ON focus.event_id=item.event_id
    JOIN clockgrove.conversation_sessions AS session
      ON session.tenant_id = item.tenant_id AND session.session_id = row_session_id
    -- Match selection and memory RLS still run first. Reading the payload here requires the
    -- caller's private ceiling, as does the speaker's directional relationship table below.
    LEFT JOIN clockgrove.cognitive_events AS event
      ON event.tenant_id = item.tenant_id AND event.event_id = item.event_id
     AND clockgrove.runtime_can_access(event.tenant_id,event.privacy_class)
    LEFT JOIN LATERAL (
      SELECT max(subject.rank)::integer AS rank
        FROM (
          SELECT sum(edge.magnitude) AS rank
            FROM clockgrove.actor_relationships AS edge
           WHERE clockgrove.runtime_can_access(edge.tenant_id,edge.privacy_class)
             AND clockgrove.runtime_world_cognition_reader(edge.tenant_id,edge.world_id)
             AND edge.tenant_id = session.tenant_id AND edge.world_id = session.world_id
             AND edge.timeline_id = session.timeline_id AND edge.actor_id = session.actor_id
             AND edge.to_actor_id <> session.actor_id
             AND edge.relationship_type IN ('familiarity', 'affection')
             AND CASE item.source_kind
                   WHEN 'belief' THEN edge.to_actor_id = event.payload -> 'proposition' ->> 'subject'
                   WHEN 'episode' THEN (event.payload -> 'participants') ? edge.to_actor_id
                   ELSE false
                 END
           GROUP BY edge.to_actor_id
        ) AS subject
    ) AS closeness ON event.event_id IS NOT NULL
   ORDER BY tier, rank DESC, relationship DESC, item.source_kind, item.source_id
   LIMIT 20
  )
  SELECT source_kind,source_id,revision,event_id,content,byte_length,source_hash,rank,relationship
  FROM selected ORDER BY tier,sequence_number DESC NULLS LAST,rank DESC,relationship DESC,source_kind,source_id
$$;
CREATE OR REPLACE FUNCTION clockgrove.actor_heard_words(row_tenant_id text, row_session_id text, row_query text) RETURNS TABLE(event_id text, rank integer)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH scope AS MATERIALIZED (
    SELECT * FROM clockgrove.resident_window(row_tenant_id,row_session_id,NULL)
  ), heard AS MATERIALIZED (
    SELECT item.event_id, item.source_id
      FROM scope
      JOIN clockgrove.cognitive_search AS item
        ON item.tenant_id = row_tenant_id AND item.event_id = scope.event_id
     WHERE item.source_kind = 'episode' AND item.epistemic = 'direct'
       AND item.search_vector @@ 'visitorspeech | visitor & common | order & told'::tsquery
       -- Of the commons' events only an ending has words: a change of amounts is no heard line.
       AND (item.search_vector @@ 'visitorspeech | order & told'::tsquery OR (
         SELECT ending.payload #>> '{fact,says}'
           FROM clockgrove.cognitive_events AS c
           JOIN clockgrove.events AS ending
             ON ending.tenant_id = c.tenant_id AND ending.event_id = c.payload ->> 'sourceEventId'
            AND ending.event_type = 'visitor.commons'
          WHERE c.tenant_id = row_tenant_id AND c.event_id = item.event_id) IS NOT NULL)
     ORDER BY scope.priority,item.actor_sequence DESC,item.event_id LIMIT 512
  ), dialogue AS (
    SELECT * FROM heard
    UNION ALL
    -- Visible silence requests cannot displace any of the newest 512 heard lines.
    (SELECT item.event_id, item.source_id
       FROM scope JOIN clockgrove.cognitive_search item
         ON item.tenant_id = row_tenant_id AND item.event_id = scope.event_id
      WHERE item.source_kind = 'episode' AND item.epistemic = 'direct'
        AND item.search_vector @@ 'visitor & quiet'::tsquery
        AND item.content LIKE 'episode visitor.quiet %'
      ORDER BY scope.priority,item.actor_sequence DESC,item.event_id LIMIT 512)
  ), recalled AS (
    -- Rank the same redacted words and appearances a Talk may read. A bystander's
    -- whisper has a gesture to find, but no text to match even indirectly.
    SELECT h.event_id, to_tsvector('pg_catalog.english'::regconfig, format('%s %s %s %s',
             r.source ->> 'text', r.source ->> 'visitor', r.source ->> 'resident',
             CASE r.source ->> 'kind'
               WHEN 'address' THEN 'asked question spoke'
               WHEN 'answer' THEN 'answered reply'
               WHEN 'quiet' THEN 'asked quiet silence'
               WHEN 'whisper' THEN 'whisper' END)) AS words
      FROM (SELECT array_agg(source_id) AS ids FROM dialogue HAVING count(*) > 0) batch
      CROSS JOIN LATERAL clockgrove.actor_memory_recall(row_tenant_id, row_session_id, batch.ids) r
      JOIN dialogue h USING (source_id)
     WHERE r.source_event_type IN ('order.told', 'visitor.commons', 'VisitorSpeech', 'visitor.quiet')
  )
  SELECT event_id, round(ts_rank(words, clockgrove.actor_memory_query(row_query)) * 1000000)::integer
    FROM recalled WHERE words @@ clockgrove.actor_memory_query(row_query)
$$;

CREATE OR REPLACE FUNCTION clockgrove.delete_kept_worlds(t text, doomed text[]) RETURNS void
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  -- Wait for in-flight foreign key references before taking the deletion snapshot.
  PERFORM 1 FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed) FOR UPDATE;
  WITH d1 AS (DELETE FROM clockgrove.actor_activation_policies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d2 AS (DELETE FROM clockgrove.actor_activations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d3 AS (DELETE FROM clockgrove.actor_beliefs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d4 AS (DELETE FROM clockgrove.actor_document_versions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d5 AS (DELETE FROM clockgrove.actor_documents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d6 AS (DELETE FROM clockgrove.actor_mute_changes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d7 AS (DELETE FROM clockgrove.actor_mutes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d8 AS (DELETE FROM clockgrove.actor_policy_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d9 AS (DELETE FROM clockgrove.actor_policy_retirements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d10 AS (DELETE FROM clockgrove.actor_process_segments WHERE tenant_id = t AND process_id IN (SELECT process_id FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed))),
  d11 AS (DELETE FROM clockgrove.actor_processes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d12 AS (DELETE FROM clockgrove.actor_relationships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d13 AS (DELETE FROM clockgrove.actor_reply_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d14 AS (DELETE FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d15 AS (DELETE FROM clockgrove.artifact_data_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d16 AS (DELETE FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)),
  d17 AS (DELETE FROM clockgrove.artifact_tombstones WHERE tenant_id = t AND world_id = ANY (doomed)),
  d18 AS (DELETE FROM clockgrove.authoring_workflow_events WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d19 AS (DELETE FROM clockgrove.authoring_workflow_transitions WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed))),
  d20 AS (DELETE FROM clockgrove.authoring_workflows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d21 AS (DELETE FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d22 AS (DELETE FROM clockgrove.changeset_applications WHERE tenant_id = t AND (branch_timeline_id, changeset_id) IN (SELECT branch_timeline_id, changeset_id FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed))),
  d23 AS (DELETE FROM clockgrove.changesets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d24 AS (DELETE FROM clockgrove.channel_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d25 AS (DELETE FROM clockgrove.clock_admissions WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d26 AS (DELETE FROM clockgrove.cognitive_embeddings WHERE tenant_id = t AND world_id = ANY (doomed)),
  recall AS (DELETE FROM clockgrove.resident_recall WHERE tenant_id = t AND world_id = ANY (doomed)),
  d27 AS (DELETE FROM clockgrove.cognitive_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d28 AS (DELETE FROM clockgrove.cognitive_search WHERE tenant_id = t AND world_id = ANY (doomed)),
  d29 AS (DELETE FROM clockgrove.command_receipts WHERE tenant_id = t AND target_address ->> 'worldId' = ANY (doomed)),
  d30 AS (DELETE FROM clockgrove.compiled_policy_artifacts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d31 AS (DELETE FROM clockgrove.consolidation_jobs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d32 AS (DELETE FROM clockgrove.consolidation_wake_inputs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d33 AS (DELETE FROM clockgrove.context_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d34 AS (DELETE FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d35 AS (DELETE FROM clockgrove.conversation_participants WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d36 AS (DELETE FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d37 AS (DELETE FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d38 AS (DELETE FROM clockgrove.conversation_turns WHERE tenant_id = t AND (session_id, input_sequence) IN (SELECT session_id, sequence FROM clockgrove.conversation_messages WHERE tenant_id = t AND (content_artifact_id, privacy_class) IN (SELECT artifact_id, privacy_class FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed)))),
  d39 AS (DELETE FROM clockgrove.decision_call_recoveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d40 AS (DELETE FROM clockgrove.decision_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d41 AS (DELETE FROM clockgrove.decision_cognition_reads WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d42 AS (DELETE FROM clockgrove.decision_utility_inputs WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d43 AS (DELETE FROM clockgrove.deliveries WHERE tenant_id = t AND world_id = ANY (doomed)),
  d44 AS (DELETE FROM clockgrove.delivery_consent WHERE tenant_id = t AND world_id = ANY (doomed)),
  d45 AS (DELETE FROM clockgrove.delivery_sink_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d46 AS (DELETE FROM clockgrove.document_change_sets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_earlier_places AS (DELETE FROM clockgrove.earlier_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d47 AS (DELETE FROM clockgrove.effect_approvals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d48 AS (DELETE FROM clockgrove.effect_attempts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d49 AS (DELETE FROM clockgrove.effect_intents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d50 AS (DELETE FROM clockgrove.effect_resolutions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d51 AS (DELETE FROM clockgrove.embedding_routes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d52 AS (DELETE FROM clockgrove.embedding_sweeps WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back AS (DELETE FROM clockgrove.taken_back WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_taken_back_rows AS (DELETE FROM clockgrove.taken_back_rows WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_images AS (DELETE FROM clockgrove.undo_images WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_undo_lines AS (DELETE FROM clockgrove.undo_lines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_points AS (DELETE FROM clockgrove.undo_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_undo_requests AS (DELETE FROM clockgrove.undo_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d53 AS (DELETE FROM clockgrove.event_dispatches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d54 AS (DELETE FROM clockgrove.journal_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d55 AS (DELETE FROM clockgrove.feature_model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d56 AS (DELETE FROM clockgrove.field_guide_operations WHERE tenant_id = t AND proposal_artifact_id IN (SELECT artifact_id FROM clockgrove.artifact_references WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_fork_points AS (DELETE FROM clockgrove.fork_points WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_fork_rows AS (DELETE FROM clockgrove.fork_row_changes WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_fork_decay AS (DELETE FROM clockgrove.fork_relationship_decay WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d57 AS (DELETE FROM clockgrove.fork_manifests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d58 AS (DELETE FROM clockgrove.graph_claims WHERE tenant_id = t AND world_id = ANY (doomed)),
  d59 AS (DELETE FROM clockgrove.graph_edges WHERE tenant_id = t AND world_id = ANY (doomed)),
  d60 AS (DELETE FROM clockgrove.graph_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d61 AS (DELETE FROM clockgrove.graph_nodes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d62 AS (DELETE FROM clockgrove.graph_proposal_decisions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d63 AS (DELETE FROM clockgrove.graph_proposals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d64 AS (DELETE FROM clockgrove.graph_provider_refusals WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d_player_attempt_words AS (DELETE FROM clockgrove.player_attempt_words WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_player_history AS (DELETE FROM clockgrove.player_history WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_requests AS (DELETE FROM clockgrove.hint_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d_hint_rulings AS (DELETE FROM clockgrove.hint_rulings WHERE tenant_id = t AND town_id = ANY (doomed)),
  d65 AS (DELETE FROM clockgrove.ingestion_chunks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d66 AS (DELETE FROM clockgrove.ingestion_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d67 AS (DELETE FROM clockgrove.ingestion_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d68 AS (DELETE FROM clockgrove.ingestion_reconcile_picks WHERE tenant_id = t AND request_id IN (SELECT request_id FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed))),
  d69 AS (DELETE FROM clockgrove.ingestion_requests WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70 AS (DELETE FROM clockgrove.inspector_accesses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70_words AS (DELETE FROM clockgrove.living_report_words WHERE tenant_id = t AND world_id = ANY (doomed)),
  d70_reports AS (DELETE FROM clockgrove.living_reports WHERE tenant_id = t AND world_id = ANY (doomed)),
  d71 AS (DELETE FROM clockgrove.mcp_bindings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d72 AS (DELETE FROM clockgrove.mcp_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d73 AS (DELETE FROM clockgrove.mcp_read_admissions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d74 AS (DELETE FROM clockgrove.mcp_read_retry_refusals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d75 AS (DELETE FROM clockgrove.mcp_read_switches WHERE tenant_id = t AND world_id = ANY (doomed)),
  d76 AS (DELETE FROM clockgrove.mcp_read_turn_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d77 AS (DELETE FROM clockgrove.media_deletions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d78 AS (DELETE FROM clockgrove.media_consents WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79_gone AS (DELETE FROM clockgrove.media_gone WHERE tenant_id = t AND world_id = ANY (doomed)),
  d79 AS (DELETE FROM clockgrove.media_items WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80 AS (DELETE FROM clockgrove.media_uploads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_addresses AS (DELETE FROM clockgrove.member_news_addresses WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_news AS (DELETE FROM clockgrove.member_news WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_places AS (DELETE FROM clockgrove.member_news_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d80_signals AS (DELETE FROM clockgrove.member_news_signals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d81 AS (DELETE FROM clockgrove.media_forgettings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82 AS (DELETE FROM clockgrove.media_forgotten_runs WHERE tenant_id = t AND world_id = ANY (doomed)),
  game_writings AS (DELETE FROM clockgrove.game_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d82_writings AS (DELETE FROM clockgrove.media_writings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d83 AS (DELETE FROM clockgrove.member_feed_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d84 AS (DELETE FROM clockgrove.model_breaker_transitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d85 AS (DELETE FROM clockgrove.model_calls WHERE tenant_id = t AND world_id = ANY (doomed)),
  d86 AS (DELETE FROM clockgrove.model_delivery_heads WHERE tenant_id = t AND world_id = ANY (doomed)),
  d87 AS (DELETE FROM clockgrove.moderation_case_audit WHERE tenant_id = t AND world_id = ANY (doomed)),
  d88 AS (DELETE FROM clockgrove.moderation_case_evidence WHERE tenant_id = t AND world_id = ANY (doomed)),
  d89 AS (DELETE FROM clockgrove.moderation_case_grants WHERE tenant_id = t AND world_id = ANY (doomed)),
  d90 AS (DELETE FROM clockgrove.moderation_case_keys WHERE tenant_id = t AND world_id = ANY (doomed)),
  d91 AS (DELETE FROM clockgrove.moderation_case_widenings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d92 AS (DELETE FROM clockgrove.moderation_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d93 AS (DELETE FROM clockgrove.moderation_eval_label_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d94 AS (DELETE FROM clockgrove.moderation_eval_labels WHERE tenant_id = t AND world_id = ANY (doomed)),
  d95 AS (DELETE FROM clockgrove.moderation_legal_holds WHERE tenant_id = t AND world_id = ANY (doomed)),
  d96 AS (DELETE FROM clockgrove.moderation_shadow WHERE tenant_id = t AND world_id = ANY (doomed)),
  d97 AS (DELETE FROM clockgrove.offer_presentations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d97_owners AS (DELETE FROM clockgrove.owner_placements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d98 AS (DELETE FROM clockgrove.partition_cognition WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d99 AS (DELETE FROM clockgrove.partition_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d100 AS (DELETE FROM clockgrove.partition_state_rows WHERE tenant_id = t AND timeline_id IN (SELECT timeline_id FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed))),
  d101 AS (DELETE FROM clockgrove.partition_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  d102 AS (DELETE FROM clockgrove.perception_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d103 AS (DELETE FROM clockgrove.pilot_turn_budgets WHERE tenant_id = t AND session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d104 AS (DELETE FROM clockgrove.pilot_world_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d105 AS (DELETE FROM clockgrove.preview_activity_receipts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d106 AS (DELETE FROM clockgrove.preview_installation_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d107 AS (DELETE FROM clockgrove.preview_model_binding_denials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d108 AS (DELETE FROM clockgrove.principal_sanction_journal WHERE tenant_id = t AND world_id = ANY (doomed)),
  d109 AS (DELETE FROM clockgrove.principal_sanction_statements WHERE tenant_id = t AND world_id = ANY (doomed)),
  d110 AS (DELETE FROM clockgrove.principal_sanctions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d111 AS (DELETE FROM clockgrove.promotions WHERE tenant_id = t AND authority_decision_id IN (SELECT authority_decision_id FROM clockgrove.authority_decisions WHERE tenant_id = t AND world_id = ANY (doomed))),
  d112 AS (DELETE FROM clockgrove.referee_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d113 AS (DELETE FROM clockgrove.rerun_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d114 AS (DELETE FROM clockgrove.retrieval_cache WHERE tenant_id = t AND world_id = ANY (doomed)),
  d115 AS (DELETE FROM clockgrove.rule_firings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d116 AS (DELETE FROM clockgrove.rule_pass_cursors WHERE tenant_id = t AND world_id = ANY (doomed)),
  d117 AS (DELETE FROM clockgrove.run_steps WHERE tenant_id = t AND run_id IN (SELECT run_id FROM clockgrove.agent_runs WHERE tenant_id = t AND world_id = ANY (doomed))),
  d118 AS (DELETE FROM clockgrove.runtime_operator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d119 AS (DELETE FROM clockgrove.snapshot_cognition WHERE tenant_id = t AND snapshot_id IN (SELECT snapshot_id FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed))),
  d120 AS (DELETE FROM clockgrove.snapshots WHERE tenant_id = t AND world_id = ANY (doomed)),
  d121 AS (DELETE FROM clockgrove.streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d122 AS (DELETE FROM clockgrove.tenant_principals WHERE tenant_id = t AND system_world_id = ANY (doomed)),
  d123 AS (DELETE FROM clockgrove.timeline_partitions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124 AS (DELETE FROM clockgrove.timelines WHERE tenant_id = t AND world_id = ANY (doomed)),
  d124_choices AS (DELETE FROM clockgrove.turn_choices WHERE tenant_id = t AND world_id = ANY (doomed)),
  d125 AS (DELETE FROM clockgrove.turn_memory_selections WHERE tenant_id = t AND (session_id, message_id) IN (SELECT session_id, message_id FROM clockgrove.conversation_turn_fibers WHERE tenant_id = t AND world_id = ANY (doomed))),
  d126 AS (DELETE FROM clockgrove.usage_admission_hooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d127 AS (DELETE FROM clockgrove.usage_budgets WHERE tenant_id = t AND world_id = ANY (doomed)),
  d128 AS (DELETE FROM clockgrove.usage_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d129 AS (DELETE FROM clockgrove.usage_reservations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d130 AS (DELETE FROM clockgrove.usage_tallies WHERE tenant_id = t AND world_id = ANY (doomed)),
  d131 AS (DELETE FROM clockgrove.usage_webhooks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d132 AS (DELETE FROM clockgrove.visitor_moderation_settings WHERE tenant_id = t AND world_id = ANY (doomed)),
  d133 AS (DELETE FROM clockgrove.visitor_moderator_actions WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134 AS (DELETE FROM clockgrove.visitor_reviews WHERE tenant_id = t AND world_id = ANY (doomed)),
  d134_waiting AS (DELETE FROM clockgrove.waiting_acts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135 AS (DELETE FROM clockgrove.wake_triage WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_checks AS (DELETE FROM clockgrove.player_media_checks WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_counters AS (DELETE FROM clockgrove.media_counters WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_counts AS (DELETE FROM clockgrove.player_media_counts WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_media AS (DELETE FROM clockgrove.world_media WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_shelf_withdrawals AS (DELETE FROM clockgrove.media_shelf_withdrawals WHERE tenant_id = t AND world_id = ANY (doomed)),
  d135_shelf AS (DELETE FROM clockgrove.media_shelf WHERE tenant_id = t AND world_id = ANY (doomed)),
  d136 AS (DELETE FROM clockgrove.world_memberships WHERE tenant_id = t AND world_id = ANY (doomed)),
  d137 AS (DELETE FROM clockgrove.world_modes WHERE tenant_id = t AND world_id = ANY (doomed)),
  d138 AS (DELETE FROM clockgrove.world_offers WHERE tenant_id = t AND world_id = ANY (doomed)),
  d139 AS (DELETE FROM clockgrove_birth.birth_cognitive_seed_refs WHERE tenant_id = t AND world_id = ANY (doomed)),
  d140 AS (DELETE FROM clockgrove_birth.birth_random_streams WHERE tenant_id = t AND world_id = ANY (doomed)),
  d141 AS (DELETE FROM clockgrove_birth.birth_schedules WHERE tenant_id = t AND world_id = ANY (doomed)),
  d142 AS (DELETE FROM clockgrove_birth.birth_space_state WHERE tenant_id = t AND world_id = ANY (doomed)),
  d143 AS (DELETE FROM clockgrove_birth.birth_state_sections WHERE tenant_id = t AND world_id = ANY (doomed)),
  owner_history AS (DELETE FROM clockgrove_birth.owner_events WHERE tenant_id = t AND world_id = ANY (doomed)),
  d144 AS (DELETE FROM clockgrove_birth.pack_installations WHERE tenant_id = t AND world_id = ANY (doomed)),
  d145 AS (DELETE FROM clockgrove_birth.provisioning_cases WHERE tenant_id = t AND world_id = ANY (doomed)),
  d146 AS (DELETE FROM clockgrove_birth.world_birth_states WHERE tenant_id = t AND world_id = ANY (doomed)),
  guest_places AS (DELETE FROM clockgrove_management.guest_places WHERE tenant_id = t AND world_id = ANY (doomed)),
  d147 AS (DELETE FROM clockgrove_mcp.credentials WHERE tenant_id = t AND world_id = ANY (doomed)),
  d148 AS (DELETE FROM clockgrove_birth.world_invitations WHERE tenant_id = t AND world_id = ANY (doomed))
  DELETE FROM clockgrove.worlds WHERE tenant_id = t AND world_id = ANY (doomed);
END $$;
