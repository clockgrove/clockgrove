-- A deleted photo or recording leaves the world and its characters' memories (issue 1930).
ALTER TABLE clockgrove.artifact_references ADD COLUMN erased_at timestamp with time zone;
ALTER TABLE clockgrove.artifact_references DROP CONSTRAINT artifact_references_one_location;
ALTER TABLE clockgrove.artifact_references
    ADD CONSTRAINT artifact_references_one_location CHECK ((((inline_content IS NULL) <> (storage_key IS NULL)) OR ((erased_at IS NOT NULL) AND (inline_content IS NULL))));

-- Deleting a brought photo or recording (issue 1930). A thing counts as erased once its desk item no
-- longer holds words, whether its marker is still there or has gone.
CREATE FUNCTION clockgrove.erased_brought_things(t text, w text) RETURNS TABLE(object_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT DISTINCT e.payload ->> 'objectId' FROM clockgrove.events AS e
   WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought'
     AND NOT EXISTS (SELECT 1 FROM clockgrove.media_desk_items AS kept
       WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, e.payload ->> 'mediaId')
         AND kept.state IN ('kept', 'words'))
$$;
REVOKE ALL ON FUNCTION clockgrove.erased_brought_things(text,text) FROM PUBLIC;

-- Whether a public visitor event acts on or shows the thing.
CREATE FUNCTION clockgrove.event_names_thing(payload jsonb, thing text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog AS $$
  SELECT coalesce(thing IN (payload ->> 'objectId', payload ->> 'targetId', payload ->> 'toolId',
    payload #>> '{action,objectId}', payload #>> '{effect,targetId}'), false)
$$;
REVOKE ALL ON FUNCTION clockgrove.event_names_thing(jsonb,text) FROM PUBLIC;

-- Whether an event, public or a character's own (a perception, an episode, a belief), is about an
-- erased brought thing or was drawn from one that is, however far. Memories, and the summaries drawn
-- from them, are rebuilt without such events.
CREATE FUNCTION clockgrove.about_erased_media(t text, w text, e text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH RECURSIVE gone AS MATERIALIZED (
    SELECT erased.object_id FROM clockgrove.erased_brought_things(t, w) AS erased
     WHERE clockgrove.has_runtime_context(t)
  ), cited(event_id) AS (
    SELECT e WHERE EXISTS (SELECT 1 FROM gone)
    UNION SELECT source.id FROM cited JOIN clockgrove.cognitive_events AS own
        ON own.tenant_id = t AND own.world_id = w AND own.event_id = cited.event_id
      CROSS JOIN LATERAL (SELECT own.payload ->> 'sourceEventId' AS id
        UNION ALL SELECT each.value ->> 'id' FROM jsonb_array_elements(own.payload #> '{provenance,sources}') AS each(value)) AS source
      WHERE source.id IS NOT NULL
  )
  SELECT EXISTS (SELECT 1 FROM cited CROSS JOIN gone
     WHERE EXISTS (SELECT 1 FROM clockgrove.events AS shown
             WHERE shown.tenant_id = t AND shown.world_id = w AND shown.event_id = cited.event_id
               AND shown.event_type LIKE 'visitor.%'
               AND clockgrove.event_names_thing(shown.payload, gone.object_id))
        OR EXISTS (SELECT 1 FROM clockgrove.cognitive_events AS own
             WHERE own.tenant_id = t AND own.world_id = w AND own.event_id = cited.event_id
               AND (own.payload -> 'participants' ? gone.object_id
                 OR own.payload #>> '{perceived,targetId}' = gone.object_id)))
$$;
REVOKE ALL ON FUNCTION clockgrove.about_erased_media(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.about_erased_media(text,text,text) TO clockgrove_runtime;

CREATE OR REPLACE VIEW clockgrove.cognitive_search_journal WITH (security_invoker='true') AS
 SELECT event.tenant_id,
    event.world_id,
    event.timeline_id,
    event.actor_id,
    event.event_id,
    event.actor_sequence,
        CASE event.event_type
            WHEN 'BeliefRevised'::text THEN 'belief'::text
            ELSE 'episode'::text
        END AS source_kind,
        CASE event.event_type
            WHEN 'BeliefRevised'::text THEN (event.payload ->> 'beliefId'::text)
            ELSE (event.payload ->> 'episodeId'::text)
        END AS source_id,
        CASE event.event_type
            WHEN 'BeliefRevised'::text THEN ((event.payload ->> 'revision'::text))::integer
            ELSE 1
        END AS revision,
    ((event.payload -> 'provenance'::text) ->> 'epistemic'::text) AS epistemic,
    text.content,
    octet_length(text.content) AS byte_length,
    encode(sha256(convert_to(text.content, 'UTF8'::name)), 'hex'::text) AS source_hash,
    event.principal_id
   FROM (clockgrove.cognitive_events event
     CROSS JOIN LATERAL ( SELECT clockgrove.cognitive_search_text(event.event_type, event.payload) AS cognitive_search_text) text(content))
  WHERE ((event.event_type = ANY (ARRAY['BeliefRevised'::text, 'EpisodeRecorded'::text])) AND (event.schema_version = 2) AND (event.principal_id = ('system:world:'::text || event.world_id))
    AND NOT clockgrove.about_erased_media(event.tenant_id, event.world_id, event.event_id));

DROP TRIGGER cognitive_search_no_delete ON clockgrove.cognitive_search;
CREATE TRIGGER cognitive_search_no_delete BEFORE DELETE ON clockgrove.cognitive_search FOR EACH ROW WHEN (OLD.source_kind <> 'source' AND NOT clockgrove.about_erased_media(OLD.tenant_id, OLD.world_id, OLD.event_id)) EXECUTE FUNCTION clockgrove.reject_journal_mutation();

CREATE OR REPLACE FUNCTION clockgrove.consolidation_source_available(t text,w text,tl text,e text,h text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'pg_catalog','clockgrove' AS $$
 WITH RECURSIVE cut AS (
   SELECT parent_timeline_id,manifest FROM clockgrove.fork_manifests
    WHERE tenant_id=t AND world_id=w AND branch_timeline_id=tl
 ), cognition AS NOT MATERIALIZED (
   SELECT c.* FROM clockgrove.cognitive_events c WHERE c.tenant_id=t AND c.world_id=w
     AND (c.timeline_id=tl OR EXISTS (SELECT 1 FROM cut,jsonb_array_elements(manifest->'cognitiveHeads') head
       WHERE c.timeline_id=cut.parent_timeline_id AND c.actor_id=head->>'actorId'
         AND c.actor_sequence<=(head->>'actorSequence')::bigint))
 ), ancestry(id) AS (
   SELECT e UNION
   SELECT source->>'id' FROM ancestry a
     JOIN cognition c ON c.event_id=a.id
     CROSS JOIN LATERAL jsonb_array_elements(c.payload->'provenance'->'sources') source
 ), bounded AS MATERIALIZED (SELECT id FROM ancestry LIMIT 513)
 SELECT clockgrove.has_runtime_context(t)
   AND (clockgrove.runtime_principal_id()='system:world:'||w
     OR clockgrove.runtime_can_access(t,'private_cognition') AND clockgrove.runtime_world_cognition_reader(t,w)
     OR clockgrove.runtime_can_access(t,'conversation') AND EXISTS (
       SELECT 1 FROM cognition root JOIN clockgrove.conversation_sessions session
         ON session.tenant_id=t AND session.world_id=w AND session.timeline_id=tl AND session.actor_id=root.actor_id
       WHERE root.tenant_id=t AND root.world_id=w AND root.event_id=e
         AND session.state<>'deleted' AND clockgrove.runtime_conversation_participant(t,session.session_id))
     OR EXISTS (SELECT 1 FROM clockgrove.events event JOIN clockgrove.world_memberships member
       ON member.tenant_id=t AND member.world_id=w AND member.timeline_id=tl AND member.space_id=event.space_id
       AND member.principal_id=clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(member)
       AND 'runtime:world-observe'=ANY(member.grants)
       AND member.privacy_ceiling->'allowedCategories' ? 'public_scene'
       WHERE event.tenant_id=t AND event.world_id=w AND event.timeline_id=tl AND event.event_id=e
         AND event.privacy_class='public_scene' AND clockgrove.runtime_can_access(t,'public_scene')))
   AND (EXISTS (SELECT 1 FROM cognition c WHERE c.event_id=e AND c.payload_hash=h)
     OR EXISTS (SELECT 1 FROM clockgrove.events c
       WHERE c.tenant_id=t AND c.world_id=w AND c.timeline_id=tl AND c.event_id=e AND c.payload_hash=h
         AND (c.event_type<>'VisitorSpeech' OR c.payload->>'kind' IN ('say','emote'))))
   AND (SELECT count(*)<=512 FROM bounded)
   AND NOT EXISTS (SELECT 1 FROM bounded a JOIN clockgrove.events event
     ON event.tenant_id=t AND event.world_id=w AND event.event_id=a.id
       AND (event.timeline_id=tl OR event.timeline_id=(SELECT parent_timeline_id FROM cut))
     JOIN clockgrove.ingestion_requests request ON request.tenant_id=t AND request.world_id=w AND request.timeline_id=event.timeline_id
       AND request.observation_interpretation->>'commandId'=event.command_id
     WHERE request.state='deleted' OR clockgrove.ingestion_due_end(t,request.request_id)='deleted')
   -- Nor what a character perceived of a photo or recording since deleted (issue 1930).
   AND NOT EXISTS (SELECT 1 FROM bounded a WHERE clockgrove.about_erased_media(t,w,a.id))
$$;

-- Rule replay folds a withdrawal, as it folds every other visitor state event.
CREATE OR REPLACE FUNCTION clockgrove.rule_replay_positions(t text, w text, tl text, p text, first_sequence bigint, last_sequence bigint)
RETURNS TABLE(head text, entry jsonb)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT clockgrove.has_runtime_context(t)
     OR clockgrove.runtime_principal_id() IS DISTINCT FROM ('system:world:' || w)
     OR NOT clockgrove.privacy_allows('public_scene')
     OR NOT EXISTS (SELECT FROM clockgrove.timeline_partitions x
       WHERE (x.tenant_id,x.world_id,x.timeline_id,x.partition_id)=(t,w,tl,p)) THEN
    RAISE EXCEPTION 'rule replay requires the scoped world system principal' USING ERRCODE = '42501';
  END IF;
  IF first_sequence < 1 OR last_sequence < first_sequence THEN
    RAISE EXCEPTION 'invalid rule replay range' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT x.head_sequence::text,
    CASE WHEN e.event_id IS NULL THEN NULL ELSE
      jsonb_build_object('partitionSequence',e.partition_sequence::text,'eventId',e.event_id,'type',e.event_type)
      || CASE WHEN e.privacy_class = 'public_scene' AND e.event_type = ANY (ARRAY[
        'visitor.brought',
        'visitor.commons',
        'visitor.mobility',
        'visitor.referee',
        'visitor.use',
        'visitor.withdrawn',
        'asset.bound',
        'asset.rebound',
        'asset.unbound',
        'boundary.departed',
        'boundary.returned',
        'comfort.changed',
        'component.authored',
        'confrontation.opened',
        'confrontation.resolved',
        'confrontation.started',
        'containment.put',
        'containment.removed',
        'containment.transferred',
        'entity.relocated',
        'entity.retyped',
        'environment.phase-changed',
        'exposure.threshold-crossed',
        'growth.integrated',
        'growth.stage-changed',
        'health.threshold-crossed',
        'lifecycle.born',
        'lifecycle.conceived',
        'lifecycle.died',
        'lifecycle.gestation-milestone',
        'lifecycle.stage-changed',
        'lifecycle.successor-intended',
        'location.changed',
        'movement.completed',
        'movement.interrupted',
        'movement.portal-crossed',
        'movement.region-entered',
        'movement.region-exited',
        'movement.region-remained',
        'movement.replanned',
        'movement.started',
        'needs.changed',
        'needs.relieved',
        'needs.threshold-crossed',
        'object.created',
        'object.retired',
        'object.settled',
        'plot.cleared',
        'plot.granted',
        'plot.planted',
        'plot.seeds-gathered',
        'plot.watered',
        'policy.successor-referenced',
        'policy.successor-unreferenced',
        'portal.authored',
        'portal.closed',
        'portal.opened',
        'process.command-attempted',
        'relationship.authored',
        'resource.appeared',
        'resource.boundary-exchanged',
        'resource.boundary-paid',
        'resource.consumed',
        'resource.offered',
        'resource.purchase-granted',
        'resource.purchase-refunded',
        'resource.spoiled',
        'resource.transferred',
        'resource.weather-integrated',
        'routine.selected',
        'rule.authored',
        'social.demonstrated',
        'social.lead-followed',
        'social.lead-offered',
        'social.promise-broken',
        'social.promise-expired',
        'social.promise-kept',
        'social.promised',
        'social.refused',
        'social.taught',
        'social.told',
        'social.waited',
        'space.authored',
        'surface.band-crossed',
        'surface.carried-drained',
        'surface.interacted',
        'surface.repaired',
        'time.advanced',
        'trade.offered',
        'trade.settled',
        'trade.withdrawn',
        'weather.changed',
        'weather.transitioned',
        'wellbeing.integrated'
      ]) THEN jsonb_build_object('physical',jsonb_build_object(
        'commandId',e.command_id,'payload',e.payload,'payloadHash',e.payload_hash,'schemaVersion',e.schema_version,
        'eventBytes',CASE WHEN convert_from(e.event_bytes,'UTF8')::jsonb->>'privacyClass' = 'public_scene'
          THEN convert_from(e.event_bytes,'UTF8') ELSE NULL END)) ELSE '{}'::jsonb END END
  FROM clockgrove.timeline_partitions x
  LEFT JOIN clockgrove.events e ON (e.tenant_id,e.world_id,e.timeline_id,e.partition_id)=(t,w,tl,p)
    AND e.partition_sequence >= first_sequence
    AND (last_sequence IS NULL OR e.partition_sequence <= last_sequence)
  WHERE (x.tenant_id,x.world_id,x.timeline_id,x.partition_id)=(t,w,tl,p)
  ORDER BY e.partition_sequence;
END
$$;

-- Really deleting a brought photo or recording (issue 1930): who may, what of it is forgotten, and
-- the prompts that quoted its words.
CREATE INDEX events_withdrawn_idx ON clockgrove.events (tenant_id, world_id, (payload ->> 'objectId'))
  WHERE event_type = 'visitor.withdrawn';

-- Whether a brought thing's desk item is still kept: until it is erased the thing stays.
CREATE FUNCTION clockgrove.brought_media_held(t text, w text, thing text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT NOT clockgrove.has_runtime_context(t)
    OR NOT EXISTS (SELECT 1 FROM clockgrove.erased_brought_things(t, w) AS gone WHERE gone.object_id = thing)
$$;
REVOKE ALL ON FUNCTION clockgrove.brought_media_held(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.brought_media_held(text,text,text) TO clockgrove_runtime;

-- The brought thing `key` names, by its own id or its desk item's, for the two who may delete it:
-- whoever brought it, and a member who holds the world owner's `runtime:world-repair` in this place.
-- `here`: it stands in this place, not withdrawn. Nobody else learns that it exists.
CREATE FUNCTION clockgrove.deletable_brought_media(t text, w text, tl text, s text, key text)
RETURNS TABLE(item text, thing text, sender text, kind text, held boolean, here boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH line AS (
    SELECT l.timeline_id, l.parent_timeline_id FROM clockgrove.timelines AS l
     WHERE (l.tenant_id, l.world_id, l.timeline_id) = (t, w, tl)
  ), brought AS (
    SELECT e.* FROM clockgrove.events AS e
     WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought'
       AND key IN (e.payload ->> 'objectId', e.payload ->> 'mediaId')
  )
  SELECT b.payload ->> 'mediaId', b.payload ->> 'objectId', b.principal_id, b.payload ->> 'mediaKind',
         clockgrove.brought_media_held(t, w, b.payload ->> 'objectId'),
         b.space_id = s AND b.timeline_id IN (line.timeline_id, line.parent_timeline_id)
           AND NOT EXISTS (SELECT 1 FROM clockgrove.events AS gone
             WHERE gone.tenant_id = t AND gone.world_id = w AND gone.event_type = 'visitor.withdrawn'
               AND gone.payload ->> 'objectId' = b.payload ->> 'objectId'
               AND gone.timeline_id IN (line.timeline_id, line.parent_timeline_id))
    FROM brought AS b CROSS JOIN line
   WHERE clockgrove.has_runtime_context(t)
     AND (b.principal_id = clockgrove.runtime_principal_id() OR EXISTS (
       SELECT 1 FROM clockgrove.world_memberships AS m
        WHERE m.tenant_id = t AND m.world_id = w AND m.space_id = s
          AND m.timeline_id IN (line.timeline_id, line.parent_timeline_id)
          AND m.principal_id = clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
          AND 'runtime:world-repair' = ANY (m.grants)))
   ORDER BY 6 DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.deletable_brought_media(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.deletable_brought_media(text,text,text,text,text) TO clockgrove_runtime;

-- Erases what a run stored of the words it recalled: its prompts, its model calls' own copies and
-- decision evidence. The reply is not touched: a line a character said can't be taken back. A
-- document the run wrote goes back to what it held before the run, or is archived empty.
CREATE FUNCTION clockgrove.scrub_run_media(t text, run text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  written record;
  earlier text;
BEGIN
  UPDATE clockgrove.artifact_references SET inline_content = NULL, erased_at = statement_timestamp()
   WHERE tenant_id = t AND erased_at IS NULL AND artifact_id IN (
     SELECT r.prompt_artifact_id FROM clockgrove.agent_runs AS r WHERE r.tenant_id = t AND r.run_id = run
     UNION SELECT step.input_artifact_id FROM clockgrove.run_steps AS step
       WHERE step.tenant_id = t AND step.run_id = run AND step.kind = 'model_attempt'
     UNION SELECT 'talk-call:' || encode(sha256(convert_to(call.call_id, 'UTF8')), 'hex')
       FROM clockgrove.model_calls AS call WHERE call.tenant_id = t AND call.run_id = run
     UNION SELECT call.artifact_id FROM clockgrove.decision_calls AS call
       WHERE call.tenant_id = t AND call.run_id = run
     UNION SELECT call.artifact_id FROM clockgrove.decision_call_recoveries AS call
       WHERE call.tenant_id = t AND call.run_id = run);
  FOR written IN
    SELECT v.document_id, v.version FROM clockgrove.actor_document_versions AS v
      JOIN clockgrove.document_change_sets AS change USING (tenant_id, change_set_id)
     WHERE v.tenant_id = t AND change.run_id = run ORDER BY v.document_id, v.version
  LOOP
    SELECT v.content INTO earlier FROM clockgrove.actor_document_versions AS v
     WHERE v.tenant_id = t AND v.document_id = written.document_id AND v.version < written.version
     ORDER BY v.version DESC LIMIT 1;
    IF NOT FOUND THEN earlier := NULL; END IF;
    UPDATE clockgrove.actor_document_versions
       SET content = coalesce(earlier, ''), byte_length = octet_length(coalesce(earlier, '')),
           source_hash = encode(sha256(convert_to(coalesce(earlier, ''), 'UTF8')), 'hex'),
           state = CASE WHEN earlier IS NULL THEN 'archived' ELSE state END
     WHERE tenant_id = t AND document_id = written.document_id AND version = written.version;
    IF earlier IS NULL THEN
      UPDATE clockgrove.actor_documents SET state = 'archived'
       WHERE tenant_id = t AND document_id = written.document_id AND current_version = written.version;
    END IF;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.scrub_run_media(text,text) FROM PUBLIC;

-- Forgets a brought item: its words, characters' memories of it, and the prompts and documents that
-- quoted them, in one transaction. A turn still running is scrubbed when it ends. It writes the same
-- every time, and answers with the storage keys of erased prompts too large to be kept in a row.
CREATE FUNCTION clockgrove.forget_media_thing(t text, w text, item text, gone text)
RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  about text[];
  episodes text[];
  turn record;
BEGIN
  -- The retrieval cache's lock comes first, as in every write of a character's memory, then the one
  -- an ending turn shares: that turn is either already ended here, or sees the item erased.
  PERFORM pg_advisory_xact_lock(hashtextextended(t || ':' || w, 740)),
          pg_advisory_xact_lock(hashtextextended('brought-media/' || t || '/' || w, 1930));
  UPDATE clockgrove.media_desk_items SET state = 'erased', words = NULL, recorded_at = statement_timestamp()
   WHERE tenant_id = t AND world_id = w AND item_id = item AND state <> 'erased';
  -- Its events, then what cites them, however far: a perception, its episode, a belief drawn from it.
  WITH RECURSIVE cited(event_id) AS (
    SELECT e.event_id FROM clockgrove.events AS e
     WHERE e.tenant_id = t AND e.world_id = w AND e.event_type LIKE 'visitor.%'
       AND clockgrove.event_names_thing(e.payload, gone)
    UNION SELECT own.event_id FROM clockgrove.cognitive_events AS own
     WHERE own.tenant_id = t AND own.world_id = w
       AND (own.payload -> 'participants' ? gone OR own.payload #>> '{perceived,targetId}' = gone)
    UNION SELECT own.event_id FROM cited JOIN clockgrove.cognitive_events AS own
      ON own.tenant_id = t AND own.world_id = w
     AND (own.payload ->> 'sourceEventId' = cited.event_id
       OR own.payload #> '{provenance,sources}' @> jsonb_build_array(jsonb_build_object('id', cited.event_id)))
  ) SELECT coalesce(array_agg(cited.event_id), '{}') INTO about FROM cited;
  SELECT coalesce(array_agg(own.payload ->> 'episodeId'), '{}') INTO episodes
    FROM clockgrove.cognitive_events AS own
   WHERE own.tenant_id = t AND own.world_id = w AND own.event_type = 'EpisodeRecorded' AND own.event_id = ANY (about);
  -- Search rows are a projection of the journal: without these it is what a rebuild now writes, and
  -- their embeddings go with them.
  DELETE FROM clockgrove.cognitive_search AS known
   WHERE known.tenant_id = t AND known.world_id = w AND known.event_id = ANY (about);
  -- The turns that recalled an episode of it, or read a document such a turn wrote.
  FOR turn IN
    WITH RECURSIVE read AS (
      SELECT m.run_id, entry ->> 'source' AS source, entry ->> 'sourceId' AS source_id, entry ->> 'version' AS version
        FROM clockgrove.context_manifests AS m
        JOIN clockgrove.agent_runs AS r ON (r.tenant_id, r.run_id) = (m.tenant_id, m.run_id)
        CROSS JOIN LATERAL jsonb_array_elements(m.entries) AS entry
       WHERE m.tenant_id = t AND m.world_id = w AND r.status <> 'running' AND entry ->> 'decision' = 'included'
    ), touched(run_id) AS (
      SELECT read.run_id FROM read WHERE read.source = 'episode' AND read.source_id = ANY (episodes)
      UNION SELECT read.run_id FROM touched
        JOIN clockgrove.document_change_sets AS change ON change.tenant_id = t AND change.run_id = touched.run_id
        JOIN clockgrove.actor_document_versions AS v ON (v.tenant_id, v.change_set_id) = (t, change.change_set_id)
        JOIN read ON read.source = 'document' AND read.source_id = v.document_id AND read.version = v.version::text
    ) SELECT touched.run_id FROM touched
  LOOP
    PERFORM clockgrove.scrub_run_media(t, turn.run_id);
  END LOOP;
  RETURN QUERY SELECT kept.storage_key FROM clockgrove.artifact_references AS kept
    WHERE kept.tenant_id = t AND kept.world_id = w AND kept.erased_at IS NOT NULL AND kept.storage_key IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_media_thing(text,text,text,text) FROM PUBLIC;

-- The same, for the two who may delete it; for anyone else it does nothing.
CREATE FUNCTION clockgrove.forget_brought_media(t text, w text, tl text, s text, item text)
RETURNS TABLE(storage_key text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT erased.storage_key FROM clockgrove.deletable_brought_media(t, w, tl, s, item) AS b
   CROSS JOIN LATERAL clockgrove.forget_media_thing(t, w, b.item, b.thing) AS erased
$$;
REVOKE ALL ON FUNCTION clockgrove.forget_brought_media(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.forget_brought_media(text,text,text,text,text) TO clockgrove_runtime;

-- A turn that recalled a memory forgotten while it ran keeps its prompt until it ends, and no longer.
CREATE FUNCTION clockgrove.scrub_ended_run_media() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('brought-media/' || NEW.tenant_id || '/' || NEW.world_id, 1930));
  IF EXISTS (SELECT 1 FROM clockgrove.erased_brought_things(NEW.tenant_id, NEW.world_id))
     AND EXISTS (SELECT 1 FROM clockgrove.agent_runs AS r
       JOIN clockgrove.context_manifests AS m USING (tenant_id, run_id)
       CROSS JOIN LATERAL jsonb_array_elements(m.entries) AS entry
       JOIN clockgrove.cognitive_events AS own ON own.tenant_id = r.tenant_id AND own.world_id = r.world_id
        AND own.event_type = 'EpisodeRecorded' AND own.payload ->> 'episodeId' = entry ->> 'sourceId'
      WHERE r.tenant_id = NEW.tenant_id AND r.run_id = NEW.run_id AND r.status <> 'running'
        AND entry ->> 'decision' = 'included' AND entry ->> 'source' = 'episode'
        AND clockgrove.about_erased_media(r.tenant_id, r.world_id, own.event_id)
        AND NOT EXISTS (SELECT 1 FROM clockgrove.cognitive_search AS known
          WHERE known.tenant_id = r.tenant_id AND known.event_id = own.event_id)) THEN
    PERFORM clockgrove.scrub_run_media(NEW.tenant_id, NEW.run_id);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.scrub_ended_run_media() FROM PUBLIC;
CREATE TRIGGER agent_runs_scrub_media AFTER UPDATE OF status ON clockgrove.agent_runs
  FOR EACH ROW WHEN (NEW.status <> 'running') EXECUTE FUNCTION clockgrove.scrub_ended_run_media();
CREATE TRIGGER decision_calls_scrub_media AFTER INSERT ON clockgrove.decision_calls
  FOR EACH ROW WHEN (NEW.run_id IS NOT NULL) EXECUTE FUNCTION clockgrove.scrub_ended_run_media();
CREATE TRIGGER decision_call_recoveries_scrub_media AFTER INSERT ON clockgrove.decision_call_recoveries
  FOR EACH ROW WHEN (NEW.run_id IS NOT NULL) EXECUTE FUNCTION clockgrove.scrub_ended_run_media();
