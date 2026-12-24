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

-- A withdrawal needs only the right to observe.
DROP FUNCTION clockgrove.visitor_authorized(text,text,text,text,text,text,text,text[],text);
CREATE FUNCTION clockgrove.visitor_authorized(t text,w text,tl text,p text,s text,membership text,persona text, expected_roles text[] DEFAULT NULL, recipient_event text DEFAULT NULL, sender_grant text DEFAULT 'runtime:world-command')
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH route AS MATERIALIZED (
    SELECT coalesce(l.parent_timeline_id,tl) AS live_id, f.physical_members->s AS members,
      (head->>'headSequence')::bigint AS cut
    FROM clockgrove.timeline_partitions h
    JOIN clockgrove.timelines l USING (tenant_id,world_id,timeline_id)
    LEFT JOIN clockgrove.fork_manifests f ON f.tenant_id=t AND f.world_id=w
      AND f.branch_timeline_id=tl AND f.parent_timeline_id=l.parent_timeline_id
    LEFT JOIN LATERAL jsonb_array_elements(f.manifest->'partitionHeads') head
      ON head->>'partitionId'=p AND head->>'spaceId'=s
    WHERE t=clockgrove.runtime_tenant_id() AND h.tenant_id=t AND h.world_id=w AND h.timeline_id=tl
      AND h.partition_id=p AND h.space_id=s AND l.state='active' AND clockgrove.world_is_ready(t,w)
      AND (l.kind='live' OR (l.kind='branch' AND l.retired_at IS NULL AND head IS NOT NULL))
  ), participants AS MATERIALIZED (
    SELECT clockgrove.runtime_principal_id() AS principal_id, membership AS membership_id,
      persona AS persona_id,true AS is_sender
    UNION ALL
    SELECT e.principal_id,e.attribution->>'worldMembershipId',e.attribution->>'personaId',false
      FROM route JOIN clockgrove.events e ON e.tenant_id=t AND e.world_id=w
       AND (e.timeline_id=tl OR (e.timeline_id=route.live_id AND e.partition_sequence<=route.cut))
       AND e.partition_id=p AND e.space_id=s AND e.event_id=recipient_event
       AND e.event_type='VisitorTransition' AND e.privacy_class='public_scene'
  ), candidates AS MATERIALIZED (
    SELECT a.is_sender,m.privacy_ceiling
    FROM route CROSS JOIN participants a JOIN clockgrove.world_memberships m
      USING (principal_id,membership_id,persona_id)
    CROSS JOIN LATERAL (SELECT route.members->m.principal_id AS facts, to_jsonb(expected_roles) AS roles_json,
      clockgrove.branch_membership_revoked(t,w,tl,s,m.principal_id) AS revoked,
      -- Taking one's own deleted thing out needs only the right to observe.
      CASE WHEN a.is_sender AND sender_grant='runtime:world-observe' THEN sender_grant
        ELSE 'runtime:world-command' END AS needed) pinned
    WHERE m.tenant_id=t AND m.world_id=w AND m.timeline_id=route.live_id AND m.space_id=s
      AND m.principal_id NOT LIKE 'system:%' AND clockgrove.membership_in_force(m)
      AND NOT ('actor'=ANY(m.roles)) AND pinned.needed=ANY(m.grants)
      AND (NOT a.is_sender OR expected_roles IS NULL OR (m.roles @> expected_roles AND m.roles <@ expected_roles))
      AND (tl=route.live_id OR (
        facts->>'membership'=m.membership_id AND facts->>'persona'=m.persona_id
        AND facts->'grants' ? pinned.needed AND facts->'categories' ? 'public_scene'
        AND (NOT a.is_sender OR expected_roles IS NULL OR
          (facts->'roles' @> roles_json AND facts->'roles' <@ roles_json))
        AND NOT pinned.revoked))
    FOR SHARE OF m
  ), valid AS (
    SELECT is_sender FROM candidates
    WHERE privacy_ceiling = jsonb_build_object(
        'version', 1, 'allowedCategories', privacy_ceiling->'allowedCategories')
      AND CASE WHEN jsonb_typeof(privacy_ceiling->'allowedCategories') = 'array' THEN (
        SELECT count(*) = count(DISTINCT value) FILTER (WHERE value IN (
          'public_scene', 'private_cognition', 'conversation', 'credential', 'operator_evidence'))
        FROM jsonb_array_elements_text(privacy_ceiling->'allowedCategories')
      ) ELSE false END
      AND privacy_ceiling->'allowedCategories' ? 'public_scene'
  )
  SELECT (EXISTS (SELECT 1 FROM valid WHERE is_sender)
    OR (membership IS NULL AND persona IS NULL AND recipient_event IS NOT NULL
      AND current_setting('app.world_step', true)=w
      AND current_setting('app.world_step_timeline', true)=tl)
    OR (membership IS NULL AND persona IS NULL AND recipient_event IS NOT NULL AND EXISTS (
      SELECT 1 FROM (SELECT nullif(current_setting('app.journal_command', true), '')::jsonb AS cmd) opened
      JOIN clockgrove.authority_decisions d ON d.tenant_id=t AND d.world_id=w AND d.timeline_id=tl
        AND d.command_id=cmd->>'commandId' AND d.authority_decision_id=cmd->>'authorityDecisionId'
      WHERE d.outcome='allow' AND cmd#>>'{route,partitionId}'=p AND cmd#>>'{route,spaceId}'=s
        AND d.inputs->>'principalId'=clockgrove.runtime_principal_id()
        AND cmd->>'basisRevision' IS NOT NULL
    )))
    AND (recipient_event IS NULL OR EXISTS (SELECT 1 FROM valid WHERE NOT is_sender))
$$;
REVOKE ALL ON FUNCTION clockgrove.visitor_authorized(text,text,text,text,text,text,text,text[],text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.visitor_authorized(text,text,text,text,text,text,text,text[],text,text) TO clockgrove_runtime;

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

-- One row for each brought thing the characters forgot. How many a world has is its forgetting epoch:
-- what was read under an earlier one may hold a forgotten thing's words. `swept_at`: the late sweep
-- has erased what was written while the forgetting ran.
CREATE TABLE clockgrove.media_forgettings (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  object_id text NOT NULL,
  forgotten_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  swept_at timestamptz,
  PRIMARY KEY (tenant_id, world_id, object_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_forgettings ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_forgettings FORCE ROW LEVEL SECURITY;
CREATE INDEX media_forgettings_unswept_idx ON clockgrove.media_forgettings (forgotten_at) WHERE swept_at IS NULL;

-- A deletion its caller was allowed, recorded before the desk is asked to erase the file: once the desk
-- has, its caller completes it, whatever they have since become. One row per item and caller.
CREATE TABLE clockgrove.media_deletions (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  item_id text NOT NULL,
  principal_id text NOT NULL,
  deletes_as text NOT NULL CHECK (deletes_as IN ('bringer', 'owner')),
  begun_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (tenant_id, world_id, item_id, principal_id),
  FOREIGN KEY (tenant_id, world_id) REFERENCES clockgrove.worlds(tenant_id, world_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_deletions FORCE ROW LEVEL SECURITY;

-- The runs whose context held a forgotten thing's words, so whatever they still write is erased too.
CREATE TABLE clockgrove.media_forgotten_runs (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  run_id text NOT NULL,
  object_id text NOT NULL,
  marked_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, run_id, object_id),
  FOREIGN KEY (tenant_id, world_id, object_id)
    REFERENCES clockgrove.media_forgettings(tenant_id, world_id, object_id) ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_forgotten_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_forgotten_runs FORCE ROW LEVEL SECURITY;
CREATE INDEX media_forgotten_runs_thing_idx ON clockgrove.media_forgotten_runs (tenant_id, world_id, object_id);

-- Erased artifacts whose stored object is still to be deleted.
CREATE INDEX artifact_references_erased_idx ON clockgrove.artifact_references (tenant_id, storage_key)
  WHERE erased_at IS NOT NULL AND storage_key IS NOT NULL;

CREATE FUNCTION clockgrove.media_epoch(t text, w text) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT count(*) FROM clockgrove.media_forgettings AS f
   WHERE clockgrove.has_runtime_context(t) AND f.tenant_id = t AND f.world_id = w
$$;
REVOKE ALL ON FUNCTION clockgrove.media_epoch(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_epoch(text,text) TO clockgrove_runtime;

-- Whether an artifact is a prompt prepared for a turn, `<session>:prompt:<run>`, whose run never
-- began. The session is matched whole: a message's artifact ends in an id its sender chose, which may
-- look like a prompt's.
CREATE FUNCTION clockgrove.unclaimed_prompt(t text, artifact text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT artifact ~ ':prompt:run-[0-9a-f-]{36}$'
    AND EXISTS (SELECT 1 FROM clockgrove.conversation_sessions AS s
      WHERE s.tenant_id = t AND s.session_id = left(artifact, -48))
    AND NOT EXISTS (SELECT 1 FROM clockgrove.agent_runs AS r
      WHERE r.tenant_id = t AND r.run_id = right(artifact, 40))
$$;
REVOKE ALL ON FUNCTION clockgrove.unclaimed_prompt(text,text) FROM PUBLIC;

-- Whether a prompt prepared under the epoch `seen` may hold something forgotten since; it is erased
-- if so. The lock holds off a forgetting until the claim that asks has recorded the prompt's run.
CREATE FUNCTION clockgrove.prompt_outdated(t text, w text, seen bigint, prompt text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF NOT clockgrove.runtime_can_access(t, 'conversation') THEN
    RAISE EXCEPTION 'prompt check refused' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('brought-media/' || t || '/' || w, 1930));
  IF clockgrove.media_epoch(t, w) = seen THEN RETURN false; END IF;
  UPDATE clockgrove.artifact_references AS kept SET inline_content = NULL, erased_at = statement_timestamp()
   WHERE kept.tenant_id = t AND kept.world_id = w AND kept.artifact_id = prompt AND kept.erased_at IS NULL
     AND clockgrove.unclaimed_prompt(t, kept.artifact_id);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.prompt_outdated(text,text,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.prompt_outdated(text,text,bigint,text) TO clockgrove_runtime;

-- The replies a session's later prompts leave out: said from a memory since forgotten. The saved
-- chat keeps them.
CREATE FUNCTION clockgrove.media_forgotten_replies(t text, s text) RETURNS SETOF text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT DISTINCT r.input_message_id || ':reply'
    FROM clockgrove.agent_runs AS r JOIN clockgrove.media_forgotten_runs AS f USING (tenant_id, run_id)
   WHERE clockgrove.runtime_conversation_participant(t, s) AND r.tenant_id = t AND r.session_id = s
$$;
REVOKE ALL ON FUNCTION clockgrove.media_forgotten_replies(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.media_forgotten_replies(text,text) TO clockgrove_runtime;

-- The one rule of who deletes a brought thing, and as whom: its `bringer`, or the world's `owner`, by
-- the stored membership or the caller's verified token (`claimed`); else NULL. The withdrawal's own
-- check admits them first, so a character, a system identity or a member who may not observe the
-- place never erases what they couldn't then take out.
CREATE FUNCTION clockgrove.deletes_brought_as(t text, w text, tl text, s text, bringer text, claimed boolean)
RETURNS text LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH caller AS MATERIALIZED (
    SELECT place.partition_id, m.membership_id, m.persona_id, m.roles
      FROM clockgrove.timelines AS line
      JOIN clockgrove.timeline_partitions AS place ON place.tenant_id = t AND place.world_id = w
       AND place.timeline_id = tl AND place.space_id = s
      JOIN clockgrove.world_memberships AS m ON m.tenant_id = t AND m.world_id = w AND m.space_id = s
       AND m.timeline_id = coalesce(line.parent_timeline_id, tl)
       AND m.principal_id = clockgrove.runtime_principal_id() AND clockgrove.membership_in_force(m)
     WHERE (line.tenant_id, line.world_id, line.timeline_id) = (t, w, tl)
  )
  SELECT CASE WHEN bringer = clockgrove.runtime_principal_id() THEN 'bringer'
              WHEN claimed OR 'owner' = ANY (caller.roles) THEN 'owner' END
    FROM caller
   WHERE clockgrove.visitor_authorized(t, w, tl, caller.partition_id, s, caller.membership_id,
     caller.persona_id, NULL, NULL, 'runtime:world-observe')
$$;
REVOKE ALL ON FUNCTION clockgrove.deletes_brought_as(text,text,text,text,text,boolean) FROM PUBLIC;

-- As whom the caller was allowed the deletion of an item they have begun; NULL if none. One begun before
-- the item was brought counts only for whoever then brought it.
CREATE FUNCTION clockgrove.begun_deletion_as(t text, w text, item text, bringer text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT d.deletes_as FROM clockgrove.media_deletions AS d
   WHERE clockgrove.has_runtime_context(t) AND (d.tenant_id, d.world_id, d.item_id) = (t, w, item)
     AND d.principal_id = clockgrove.runtime_principal_id()
     AND (d.deletes_as = 'owner' OR d.principal_id = bringer)
$$;
REVOKE ALL ON FUNCTION clockgrove.begun_deletion_as(text,text,text,text) FROM PUBLIC;

-- The brought thing `key` names, by its own id or its desk item's, for whoever may delete it, with
-- whether they do as its bringer or as the owner. NULL there: they brought it, and may no longer
-- delete it, so nothing of it is erased. `here`: it stands in this place, not withdrawn;
-- `elsewhere`: it still stands where it was brought, in another place or timeline. Nobody else learns
-- that it exists.
CREATE FUNCTION clockgrove.deletable_brought_media(t text, w text, tl text, s text, key text, claimed boolean)
RETURNS TABLE(item text, thing text, sender text, kind text, held boolean, here boolean, elsewhere boolean, deletes_as text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH line AS (
    SELECT l.timeline_id, l.parent_timeline_id FROM clockgrove.timelines AS l
     WHERE (l.tenant_id, l.world_id, l.timeline_id) = (t, w, tl)
  ), brought AS (
    SELECT e.*, ARRAY(SELECT gone.timeline_id FROM clockgrove.events AS gone
        WHERE gone.tenant_id = t AND gone.world_id = w AND gone.event_type = 'visitor.withdrawn'
          AND gone.payload ->> 'objectId' = e.payload ->> 'objectId') AS withdrawn
      FROM clockgrove.events AS e
     WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought'
       AND key IN (e.payload ->> 'objectId', e.payload ->> 'mediaId')
  )
  SELECT b.payload ->> 'mediaId', b.payload ->> 'objectId', b.principal_id, b.payload ->> 'mediaKind',
         clockgrove.brought_media_held(t, w, b.payload ->> 'objectId'),
         b.space_id = s AND NOT ARRAY[line.timeline_id, line.parent_timeline_id] && b.withdrawn
           -- A branch holds what its parent held when it was forked.
           AND (b.timeline_id = tl OR b.timeline_id = line.parent_timeline_id AND EXISTS (
             SELECT 1 FROM clockgrove.public_graph_fork_cut(t, w, tl) AS cut
              WHERE cut.partition_id = b.partition_id AND b.partition_sequence <= cut.head_sequence)),
         bool_or((b.space_id, b.timeline_id) <> (s, tl) AND NOT b.timeline_id = ANY (b.withdrawn)) OVER (),
         may.deletes_as
    FROM brought AS b CROSS JOIN line
   -- Once its words are erased, whoever began the deletion may still take the thing out.
   CROSS JOIN LATERAL (SELECT coalesce(clockgrove.deletes_brought_as(t, w, tl, s, b.principal_id, claimed),
     CASE WHEN NOT clockgrove.brought_media_held(t, w, b.payload ->> 'objectId')
       THEN clockgrove.begun_deletion_as(t, w, b.payload ->> 'mediaId', b.principal_id) END) AS deletes_as) AS may
   WHERE clockgrove.has_runtime_context(t) AND (may.deletes_as IS NOT NULL OR b.principal_id = clockgrove.runtime_principal_id())
   ORDER BY 6 DESC, 7 DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.deletable_brought_media(text,text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.deletable_brought_media(text,text,text,text,text,boolean) TO clockgrove_runtime;

-- Begins the deletion of an item, before the desk is asked: true when the caller may delete the thing it
-- became, by the one rule, or it became none yet. Records older than an item's erased marker go.
CREATE FUNCTION clockgrove.begin_media_deletion(t text, w text, tl text, s text, item text, claimed boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  bringer text;
  allowed text := 'bringer';
BEGIN
  IF NOT clockgrove.has_runtime_context(t) THEN RETURN false; END IF;
  SELECT e.principal_id INTO bringer FROM clockgrove.events AS e
   WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought' AND e.payload ->> 'mediaId' = item LIMIT 1;
  IF bringer IS NOT NULL THEN
    SELECT b.deletes_as INTO allowed FROM clockgrove.deletable_brought_media(t, w, tl, s, item, claimed) AS b;
    IF allowed IS NULL THEN RETURN false; END IF;
  END IF;
  DELETE FROM clockgrove.media_deletions AS d
   WHERE d.tenant_id = t AND d.world_id = w AND d.begun_at < statement_timestamp() - interval '8 days';
  INSERT INTO clockgrove.media_deletions (tenant_id, world_id, item_id, principal_id, deletes_as)
    VALUES (t, w, item, clockgrove.runtime_principal_id(), allowed)
    ON CONFLICT (tenant_id, world_id, item_id, principal_id)
    DO UPDATE SET deletes_as = EXCLUDED.deletes_as, begun_at = EXCLUDED.begun_at;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION clockgrove.begin_media_deletion(text,text,text,text,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.begin_media_deletion(text,text,text,text,text,boolean) TO clockgrove_runtime;

-- Erases what a run stored of the words it recalled: its prompts, model calls, decision evidence,
-- tool checkpoints and proposals, and an answer never sent. What was said stays: a line a character
-- said can't be taken back. A turn still committing keeps its answer and its command until it is done,
-- whichever of its attempts stored them: a later attempt commits what an earlier one left.
CREATE FUNCTION clockgrove.scrub_run_media(t text, run text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH own AS (
    SELECT r.session_id, r.prompt_artifact_id, r.started_at FROM clockgrove.agent_runs AS r
     WHERE r.tenant_id = t AND r.run_id = run
  ), stored(artifact_id) AS (
    SELECT own.prompt_artifact_id FROM own
    UNION SELECT unnest(ARRAY[step.input_artifact_id, step.output_artifact_id]) FROM clockgrove.run_steps AS step
      WHERE step.tenant_id = t AND step.run_id = run
    UNION SELECT 'talk-call:' || encode(sha256(convert_to(call.call_id, 'UTF8')), 'hex')
      FROM clockgrove.model_calls AS call WHERE call.tenant_id = t AND call.run_id = run
    UNION SELECT call.artifact_id FROM clockgrove.decision_calls AS call
      WHERE call.tenant_id = t AND call.run_id = run
    UNION SELECT call.artifact_id FROM clockgrove.decision_call_recoveries AS call
      WHERE call.tenant_id = t AND call.run_id = run
    -- What a turn stored, whether or not a step or its fiber ever named it, names its run. One without
    -- a run in its name was stored from this run on, before the session's next.
    UNION SELECT kept.artifact_id FROM own JOIN clockgrove.artifact_references AS kept
        ON kept.tenant_id = t AND starts_with(kept.artifact_id, own.session_id || ':')
     CROSS JOIN LATERAL (SELECT substr(kept.artifact_id, length(own.session_id) + 2) AS name) AS rest
      WHERE rest.name ~ '^(proposal|command|research|research-prompt|reply):'
        AND CASE WHEN rest.name ~ '^[a-z-]+:run-[0-9a-f-]{36}:' THEN starts_with(regexp_replace(rest.name, '^[a-z-]+:', ''), run || ':')
          ELSE kept.created_at >= own.started_at AND NOT EXISTS (SELECT 1 FROM clockgrove.agent_runs AS later
            WHERE later.tenant_id = t AND later.session_id = own.session_id
              AND later.started_at > own.started_at AND later.started_at <= kept.created_at) END
  ), needed(artifact_id) AS (
    SELECT message.content_artifact_id FROM own JOIN clockgrove.conversation_messages AS message
        ON message.tenant_id = t AND message.session_id = own.session_id
    UNION SELECT unnest(ARRAY[fiber.input_artifact_id, fiber.inbound_artifact_id] || CASE
        WHEN fiber.phase = 'committing' THEN ARRAY[fiber.reply_artifact_id, fiber.proposal_artifact_id] END)
      FROM own JOIN clockgrove.conversation_turn_fibers AS fiber
        ON fiber.tenant_id = t AND fiber.session_id = own.session_id
  )
  UPDATE clockgrove.artifact_references AS erased SET inline_content = NULL, erased_at = statement_timestamp()
   WHERE erased.tenant_id = t AND erased.erased_at IS NULL
     AND erased.artifact_id IN (SELECT stored.artifact_id FROM stored)
     AND NOT EXISTS (SELECT 1 FROM needed WHERE needed.artifact_id = erased.artifact_id)
$$;
REVOKE ALL ON FUNCTION clockgrove.scrub_run_media(text,text) FROM PUBLIC;

-- Where each line of a version came from in the one before: the place it was carried on from, or NULL
-- where it was written anew. The longest run of lines both hold in the same order is carried on, then
-- what was moved. Where the same line stood twice and the edit doesn't say which one is left, it is one
-- that isn't `told`. Versions too different to compare that way (250,000 pairs) count as moved.
CREATE FUNCTION clockgrove.carried_lines(before text[], told boolean[], here text[]) RETURNS integer[]
LANGUAGE plpgsql IMMUTABLE SET search_path TO pg_catalog AS $$
DECLARE
  origin integer[] := array_fill(NULL::integer, ARRAY[cardinality(here)]);
  shared integer := least(cardinality(before), cardinality(here));
  head integer := 0;
  tail integer := 0;
  high integer;
  wide integer;
  best integer[];
  cell integer;
  i integer;
  j integer;
BEGIN
  WHILE head < shared AND before[head + 1] = here[head + 1] AND NOT told[head + 1] LOOP
    head := head + 1;
    origin[head] := head;
  END LOOP;
  WHILE head + tail < shared AND before[cardinality(before) - tail] = here[cardinality(here) - tail]
    AND NOT told[cardinality(before) - tail] LOOP
    origin[cardinality(here) - tail] := cardinality(before) - tail;
    tail := tail + 1;
  END LOOP;
  high := cardinality(before) - head - tail;
  wide := cardinality(here) - head - tail;
  IF high > 0 AND wide > 0 AND high * wide <= 250000 THEN
    -- best[i * (wide + 1) + j + 1]: the most that the lines after the i-th and the j-th have in common.
    best := array_fill(0, ARRAY[(high + 1) * (wide + 1)]);
    FOR up IN 1..high LOOP
      i := high - up;
      FOR back IN 1..wide LOOP
        j := wide - back;
        cell := i * (wide + 1) + j + 1;
        best[cell] := greatest(best[cell + 1], best[cell + wide + 1],
          CASE WHEN before[head + i + 1] = here[head + j + 1]
            THEN best[cell + wide + 2] + CASE WHEN told[head + i + 1] THEN 9999 ELSE 10000 END END);
      END LOOP;
    END LOOP;
    i := 0;
    j := 0;
    WHILE i < high AND j < wide LOOP
      cell := i * (wide + 1) + j + 1;
      IF before[head + i + 1] = here[head + j + 1]
        AND best[cell] = best[cell + wide + 2] + (CASE WHEN told[head + i + 1] THEN 9999 ELSE 10000 END) THEN
        origin[head + j + 1] := head + i + 1;
        i := i + 1;
        j := j + 1;
      ELSIF best[cell] = best[cell + wide + 1] THEN
        i := i + 1;
      ELSE
        j := j + 1;
      END IF;
    END LOOP;
  END IF;
  RETURN ARRAY(
    WITH anew AS (
      SELECT h.place, h.line, row_number() OVER (PARTITION BY h.line ORDER BY h.place) AS nth
        FROM unnest(here) WITH ORDINALITY AS h(line, place) WHERE origin[h.place] IS NULL
    ), gone AS (
      SELECT b.place, b.line, row_number() OVER (PARTITION BY b.line ORDER BY told[b.place], b.place) AS nth
        FROM unnest(before) WITH ORDINALITY AS b(line, place)
       WHERE NOT EXISTS (SELECT 1 FROM unnest(origin) AS o(place) WHERE o.place = b.place)
    )
    SELECT coalesce(o.place, gone.place::integer) FROM unnest(origin) WITH ORDINALITY AS o(place, at)
      LEFT JOIN anew ON anew.place = o.at
      LEFT JOIN gone ON (gone.line, gone.nth) = (anew.line, anew.nth)
     ORDER BY o.at);
END $$;
REVOKE ALL ON FUNCTION clockgrove.carried_lines(text[],boolean[],text[]) FROM PUBLIC;

-- Where the lines of every document these runs wrote came from, version by version: `told` are the
-- places of the lines one of them added, there or in an earlier version that every version since has
-- carried on. What the line says never counts. `added`: this version is such a run's own and adds
-- some. A line that was taken out and later written anew is its new writer's.
CREATE FUNCTION clockgrove.document_lines_of(t text, runs text[])
RETURNS TABLE(document text, edition integer, lines text[], told integer[], added boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  written record;
  before text[];
  marked boolean[];
  said text[];
  places integer[];
  origin integer[];
BEGIN
  FOR written IN
    SELECT v.document_id, v.version, v.content, coalesce(change.run_id = ANY (runs), false) AS own
      FROM clockgrove.actor_document_versions AS v
      JOIN clockgrove.document_change_sets AS change USING (tenant_id, change_set_id)
     WHERE v.tenant_id = t AND v.document_id IN (
       SELECT theirs.document_id FROM clockgrove.document_change_sets AS made
         JOIN clockgrove.actor_document_versions AS theirs USING (tenant_id, change_set_id)
        WHERE made.tenant_id = t AND made.run_id = ANY (runs))
     ORDER BY v.document_id, v.version
  LOOP
    IF document IS DISTINCT FROM written.document_id THEN
      before := '{}';
      marked := '{}';
    END IF;
    document := written.document_id;
    edition := written.version;
    lines := string_to_array(written.content, E'\n');
    SELECT coalesce(array_agg(btrim(l.line, E' \t\r') ORDER BY l.place), '{}'), coalesce(array_agg(l.place::integer ORDER BY l.place), '{}')
      INTO said, places FROM unnest(lines) WITH ORDINALITY AS l(line, place) WHERE btrim(l.line, E' \t\r') <> '';
    IF written.own OR true = ANY (marked) THEN
      origin := clockgrove.carried_lines(before, marked, said);
      SELECT coalesce(array_agg(coalesce(marked[o.place], written.own) ORDER BY o.at), '{}'),
             coalesce(bool_or(o.place IS NULL), false) AND written.own
        INTO marked, added FROM unnest(origin) WITH ORDINALITY AS o(place, at);
    ELSE
      marked := array_fill(false, ARRAY[cardinality(said)]);
      added := false;
    END IF;
    told := ARRAY(SELECT places[m.at] FROM unnest(marked) WITH ORDINALITY AS m(is_told, at) WHERE m.is_told ORDER BY m.at);
    before := said;
    RETURN QUERY SELECT document, edition, lines, told, added;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.document_lines_of(text,text[]) FROM PUBLIC;

-- Takes every line these runs added out of characters' documents, whatever it says, and the same line
-- wherever a later version carries it, whoever wrote that; every other line stays. What such a line
-- replaced comes back where it stands, as much as the 8,192 bytes of a version hold: the version it
-- was replaced in still has the rest. A version left with nothing is archived.
CREATE FUNCTION clockgrove.scrub_run_documents(t text, runs text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  written record;
  document text;
  before text[];
  kept text[];
  replaced text[];
  back text[];
  line text;
  room integer;
  cleaned text;
BEGIN
  PERFORM 1 FROM clockgrove.actor_documents AS d WHERE d.tenant_id = t AND d.document_id IN (
      SELECT v.document_id FROM clockgrove.document_change_sets AS made
        JOIN clockgrove.actor_document_versions AS v USING (tenant_id, change_set_id)
       WHERE made.tenant_id = t AND made.run_id = ANY (runs))
    ORDER BY d.document_id FOR UPDATE;
  FOR written IN SELECT * FROM clockgrove.document_lines_of(t, runs) LOOP
    IF document IS DISTINCT FROM written.document THEN
      before := '{}';
      replaced := '{}';
    END IF;
    document := written.document;
    IF written.told = '{}' THEN
      before := written.lines;
      replaced := '{}';
      CONTINUE;
    END IF;
    SELECT coalesce(array_agg(l.line ORDER BY l.place), '{}') INTO kept
      FROM unnest(written.lines) WITH ORDINALITY AS l(line, place) WHERE NOT l.place = ANY (written.told);
    -- A later version that only carries the lines carries on what they replaced; its own edits stand.
    SELECT coalesce(array_agg(gone.line ORDER BY gone.place), '{}') INTO replaced FROM (
      SELECT l.line, l.place, btrim(l.line, E' \t\r') AS said,
             row_number() OVER (PARTITION BY btrim(l.line, E' \t\r') ORDER BY l.place) AS nth
        FROM unnest(CASE WHEN written.added THEN before ELSE replaced END) WITH ORDINALITY AS l(line, place)
    ) AS gone
     WHERE gone.said <> '' AND gone.nth > (SELECT count(*) FROM unnest(kept) AS k(line) WHERE btrim(k.line, E' \t\r') = gone.said);
    room := 8193 - (SELECT coalesce(sum(octet_length(k.line) + 1), 0) FROM unnest(kept) AS k(line));
    back := '{}';
    FOREACH line IN ARRAY replaced LOOP
      IF octet_length(line) < room THEN
        back := array_append(back, line);
        room := room - octet_length(line) - 1;
      END IF;
    END LOOP;
    SELECT coalesce(string_agg(all_of.line, E'\n' ORDER BY all_of.place, all_of.within), '') INTO cleaned FROM (
      SELECT l.line, l.place, 0::bigint AS within FROM unnest(written.lines) WITH ORDINALITY AS l(line, place)
       WHERE NOT l.place = ANY (written.told)
      UNION ALL SELECT b.line, written.told[1], b.within FROM unnest(back) WITH ORDINALITY AS b(line, within)
    ) AS all_of;
    IF btrim(cleaned, E' \t\r\n') = '' THEN cleaned := ''; END IF;
    UPDATE clockgrove.actor_document_versions AS v
       SET content = cleaned, byte_length = octet_length(cleaned),
           source_hash = encode(sha256(convert_to(cleaned, 'UTF8')), 'hex'),
           state = CASE WHEN cleaned = '' THEN 'archived' ELSE v.state END
     WHERE v.tenant_id = t AND v.document_id = document AND v.version = written.edition;
    IF cleaned = '' THEN
      UPDATE clockgrove.actor_documents AS d SET state = 'archived'
       WHERE d.tenant_id = t AND d.document_id = document AND d.current_version = written.edition;
    END IF;
    before := kept || replaced;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.scrub_run_documents(text,text[]) FROM PUBLIC;

-- The runs whose context held a forgotten episode or belief, the other attempts of their turns, and
-- those that read what such a run left behind: a document line it added, in whichever version carries
-- it on, or its reply in the chat.
CREATE FUNCTION clockgrove.runs_recalling(t text, w text, recalled text[]) RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  touched text[];
  more text[];
BEGIN
  SELECT coalesce(array_agg(DISTINCT m.run_id), '{}') INTO touched
    FROM clockgrove.context_manifests AS m CROSS JOIN LATERAL jsonb_array_elements(m.entries) AS entry
   WHERE m.tenant_id = t AND m.world_id = w AND entry ->> 'decision' = 'included'
     AND entry ->> 'source' IN ('episode', 'belief') AND entry ->> 'sourceId' = ANY (recalled);
  WHILE touched <> '{}' LOOP
    WITH carried AS (
      SELECT l.document, l.edition::text AS version FROM clockgrove.document_lines_of(t, touched) AS l
       WHERE l.told <> '{}'
    ), said AS (
      SELECT DISTINCT r.session_id, r.input_message_id || ':reply' AS message_id FROM clockgrove.agent_runs AS r
       WHERE r.tenant_id = t AND r.run_id = ANY (touched)
    ), read AS (
      SELECT m.run_id, m.session_id, entry ->> 'source' AS source, entry ->> 'sourceId' AS source_id,
             entry ->> 'version' AS version
        FROM clockgrove.context_manifests AS m CROSS JOIN LATERAL jsonb_array_elements(m.entries) AS entry
       WHERE m.tenant_id = t AND m.world_id = w AND NOT m.run_id = ANY (touched)
         AND entry ->> 'decision' = 'included' AND entry ->> 'source' IN ('document', 'message')
    )
    SELECT array_agg(DISTINCT found.run_id) INTO more FROM (
      SELECT read.run_id FROM read JOIN carried ON read.source = 'document'
         AND (read.source_id, read.version) = (carried.document, carried.version)
      UNION ALL SELECT read.run_id FROM read JOIN said ON read.source = 'message'
         AND (read.session_id, read.source_id) = (said.session_id, said.message_id)
      UNION ALL SELECT child.run_id FROM clockgrove.agent_runs AS child
       WHERE child.tenant_id = t AND child.parent_run_id = ANY (touched) AND NOT child.run_id = ANY (touched)
      UNION ALL SELECT again.run_id FROM clockgrove.agent_runs AS r JOIN clockgrove.agent_runs AS again
          ON (again.tenant_id, again.session_id, again.input_message_id) = (r.tenant_id, r.session_id, r.input_message_id)
       WHERE r.tenant_id = t AND r.run_id = ANY (touched) AND NOT again.run_id = ANY (touched)
    ) AS found;
    EXIT WHEN more IS NULL;
    touched := touched || more;
  END LOOP;
  RETURN touched;
END $$;
REVOKE ALL ON FUNCTION clockgrove.runs_recalling(text,text,text[]) FROM PUBLIC;

-- Ends the open turns of marked runs, whose context can't be read again, and erases what the runs
-- stored. A turn already committing a world command ends by itself, unless this is the late sweep.
CREATE FUNCTION clockgrove.end_forgotten_runs(t text, runs text[], late boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  turn record;
  run text;
BEGIN
  FOR turn IN
    SELECT f.session_id, f.message_id, f.run_id FROM clockgrove.conversation_turn_fibers AS f
     WHERE f.tenant_id = t AND f.run_id = ANY (runs)
       AND f.phase NOT IN ('finalizing', 'completed', 'rejected', 'cancelled', 'failed', 'abandoned')
       AND (late OR f.phase <> 'committing' OR f.proposal_artifact_id IS NULL
         OR NOT starts_with(f.proposal_artifact_id, f.session_id || ':command:'))
     ORDER BY f.session_id, f.message_id FOR UPDATE
  LOOP
    UPDATE clockgrove.run_steps AS step SET status = 'failed', outcome_code = 'interrupted',
           summary = 'Policy shadow interrupted; provider call not repeated'
     WHERE step.tenant_id = t AND step.run_id = turn.run_id AND step.kind = 'policy_shadow' AND step.status = 'running';
    UPDATE clockgrove.agent_runs AS r SET status = 'cancelled', outcome_code = 'media_forgotten'
     WHERE r.tenant_id = t AND r.run_id = turn.run_id AND r.status = 'running';
    UPDATE clockgrove.conversation_turn_fibers AS f
       SET phase = 'cancelled', outcome_code = 'media_forgotten', lease_holder = NULL
     WHERE f.tenant_id = t AND f.session_id = turn.session_id AND f.message_id = turn.message_id;
  END LOOP;
  FOREACH run IN ARRAY runs LOOP
    PERFORM clockgrove.scrub_run_media(t, run);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION clockgrove.end_forgotten_runs(text,text[],boolean) FROM PUBLIC;

-- Erases prompts stored for a turn whose claim never came, which no run names.
CREATE FUNCTION clockgrove.erase_unclaimed_prompts(t text, w text, until timestamptz) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.artifact_references AS kept SET inline_content = NULL, erased_at = statement_timestamp()
   WHERE kept.tenant_id = t AND kept.world_id = w AND kept.erased_at IS NULL AND kept.created_at <= until
     AND clockgrove.unclaimed_prompt(t, kept.artifact_id)
$$;
REVOKE ALL ON FUNCTION clockgrove.erase_unclaimed_prompts(text,text,timestamptz) FROM PUBLIC;

-- Forgets a brought item: its words, characters' memories of it, and the prompts and documents that
-- quoted them, in one transaction, whatever turn is running. It writes the same every time, and
-- answers with the storage keys of the world's erased artifacts still in the bucket.
CREATE FUNCTION clockgrove.forget_media_thing(t text, w text, item text, gone text)
RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  about text[];
  recalled text[];
  runs text[];
  fresh boolean;
BEGIN
  -- The retrieval cache's lock comes first, as in every write of a character's memory, then the one
  -- a turn's claim shares: its run is either recorded already, or sees the new epoch.
  PERFORM pg_advisory_xact_lock(hashtextextended(t || ':' || w, 740)),
          pg_advisory_xact_lock(hashtextextended('brought-media/' || t || '/' || w, 1930));
  UPDATE clockgrove.media_desk_items AS kept SET state = 'erased', words = NULL, recorded_at = statement_timestamp()
   WHERE (kept.tenant_id, kept.world_id, kept.item_id) = (t, w, item) AND kept.state <> 'erased';
  INSERT INTO clockgrove.media_forgettings (tenant_id, world_id, object_id) VALUES (t, w, gone) ON CONFLICT DO NOTHING;
  fresh := FOUND;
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
  SELECT coalesce(array_agg(coalesce(own.payload ->> 'beliefId', own.payload ->> 'episodeId')), '{}') INTO recalled
    FROM clockgrove.cognitive_events AS own
   WHERE own.tenant_id = t AND own.world_id = w AND own.event_type IN ('EpisodeRecorded', 'BeliefRevised')
     AND own.event_id = ANY (about);
  -- Search rows are a projection of the journal: without these it is what a rebuild now writes, and
  -- their embeddings go with them.
  DELETE FROM clockgrove.cognitive_search AS known
   WHERE known.tenant_id = t AND known.world_id = w AND known.event_id = ANY (about);
  runs := clockgrove.runs_recalling(t, w, recalled);
  -- A turn committing now finishes first, or finds itself ended.
  PERFORM 1 FROM clockgrove.conversation_sessions AS open WHERE open.tenant_id = t AND open.session_id IN (
      SELECT r.session_id FROM clockgrove.agent_runs AS r WHERE r.tenant_id = t AND r.run_id = ANY (runs))
    ORDER BY open.session_id FOR UPDATE;
  INSERT INTO clockgrove.media_forgotten_runs (tenant_id, world_id, run_id, object_id, marked_at)
    SELECT t, w, run, gone, clock_timestamp() FROM unnest(runs) AS run ON CONFLICT DO NOTHING;
  PERFORM clockgrove.end_forgotten_runs(t, runs, false);
  PERFORM clockgrove.scrub_run_documents(t, runs);
  IF fresh THEN PERFORM clockgrove.erase_unclaimed_prompts(t, w, 'infinity'); END IF;
  RETURN QUERY SELECT kept.storage_key FROM clockgrove.artifact_references AS kept
    WHERE kept.tenant_id = t AND kept.world_id = w AND kept.erased_at IS NOT NULL AND kept.storage_key IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_media_thing(text,text,text,text) FROM PUBLIC;

-- The same, to complete a deletion its caller has begun. An item that never became a thing has nothing to
-- forget; one whose deletion they never began is refused, so nothing is taken for done that isn't.
CREATE FUNCTION clockgrove.forget_brought_media(t text, w text, item text) RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  thing text;
  bringer text;
BEGIN
  SELECT e.payload ->> 'objectId', e.principal_id INTO thing, bringer FROM clockgrove.events AS e
   WHERE e.tenant_id = t AND e.world_id = w AND e.event_type = 'visitor.brought' AND e.payload ->> 'mediaId' = item LIMIT 1;
  IF thing IS NULL THEN RETURN; END IF;
  IF clockgrove.begun_deletion_as(t, w, item, bringer) IS NULL THEN
    RAISE EXCEPTION 'media deletion not begun' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT erased.storage_key FROM clockgrove.forget_media_thing(t, w, item, thing) AS erased;
END $$;
REVOKE ALL ON FUNCTION clockgrove.forget_brought_media(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.forget_brought_media(text,text,text) TO clockgrove_runtime;

-- What a marked run writes after it was marked is erased as it ends or records a decision.
CREATE FUNCTION clockgrove.scrub_forgotten_run() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM clockgrove.media_forgotten_runs AS f
     WHERE f.tenant_id = NEW.tenant_id AND f.run_id = NEW.run_id) THEN
    PERFORM clockgrove.scrub_run_media(NEW.tenant_id, NEW.run_id),
            clockgrove.scrub_run_documents(NEW.tenant_id, ARRAY[NEW.run_id]);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.scrub_forgotten_run() FROM PUBLIC;
CREATE TRIGGER agent_runs_scrub_media AFTER UPDATE OF status ON clockgrove.agent_runs
  FOR EACH ROW WHEN (NEW.status <> 'running') EXECUTE FUNCTION clockgrove.scrub_forgotten_run();
CREATE TRIGGER decision_calls_scrub_media AFTER INSERT ON clockgrove.decision_calls
  FOR EACH ROW WHEN (NEW.run_id IS NOT NULL) EXECUTE FUNCTION clockgrove.scrub_forgotten_run();
CREATE TRIGGER decision_call_recoveries_scrub_media AFTER INSERT ON clockgrove.decision_call_recoveries
  FOR EACH ROW WHEN (NEW.run_id IS NOT NULL) EXECUTE FUNCTION clockgrove.scrub_forgotten_run();

-- An attempt that takes over a marked one's answer or command writes from the same words, so it is
-- marked too. Once the turn is done committing, what its marked attempts stored for that is erased.
CREATE FUNCTION clockgrove.scrub_forgotten_turn() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  attempt text;
BEGIN
  IF NEW.run_id <> OLD.run_id AND NEW.reply_artifact_id IS NOT NULL THEN
    INSERT INTO clockgrove.media_forgotten_runs (tenant_id, world_id, run_id, object_id, marked_at)
      SELECT f.tenant_id, f.world_id, NEW.run_id, f.object_id, clock_timestamp() FROM clockgrove.media_forgotten_runs AS f
       WHERE f.tenant_id = OLD.tenant_id AND f.run_id = OLD.run_id ON CONFLICT DO NOTHING;
  END IF;
  IF OLD.phase = 'committing' AND NEW.phase IN ('finalizing', 'completed', 'rejected', 'cancelled', 'failed', 'abandoned') THEN
    FOR attempt IN SELECT r.run_id FROM clockgrove.agent_runs AS r
      WHERE (r.tenant_id, r.session_id, r.input_message_id) = (NEW.tenant_id, NEW.session_id, NEW.message_id)
        AND EXISTS (SELECT 1 FROM clockgrove.media_forgotten_runs AS f
          WHERE f.tenant_id = r.tenant_id AND f.run_id = r.run_id)
    LOOP
      PERFORM clockgrove.scrub_run_media(NEW.tenant_id, attempt);
    END LOOP;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION clockgrove.scrub_forgotten_turn() FROM PUBLIC;
CREATE TRIGGER conversation_turn_fibers_scrub_media AFTER UPDATE OF phase, run_id ON clockgrove.conversation_turn_fibers
  FOR EACH ROW WHEN (NEW.run_id <> OLD.run_id OR OLD.phase = 'committing' AND NEW.phase <> 'committing')
  EXECUTE FUNCTION clockgrove.scrub_forgotten_turn();

-- The scheduled sweep, which needs nobody to come back. An hour after a forgetting, when no call that
-- was under way then can still be, it erases what was stored late and ends turns whose owner was
-- lost. It answers with up to 100 storage keys of erased artifacts, from any world, still in the bucket.
CREATE FUNCTION clockgrove.sweep_forgotten_media() RETURNS TABLE(storage_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  due record;
  runs text[];
BEGIN
  FOR due IN SELECT f.tenant_id AS t, f.world_id AS w, f.object_id AS thing FROM clockgrove.media_forgettings AS f
    WHERE f.swept_at IS NULL AND f.forgotten_at <= statement_timestamp() - interval '1 hour'
    ORDER BY f.forgotten_at LIMIT 20
  LOOP
    CONTINUE WHEN NOT pg_try_advisory_xact_lock(hashtextextended('brought-media/' || due.t || '/' || due.w, 1930));
    SELECT coalesce(array_agg(f.run_id), '{}') INTO runs FROM clockgrove.media_forgotten_runs AS f
     WHERE (f.tenant_id, f.world_id, f.object_id) = (due.t, due.w, due.thing);
    PERFORM 1 FROM clockgrove.conversation_sessions AS open WHERE open.tenant_id = due.t AND open.session_id IN (
        SELECT r.session_id FROM clockgrove.agent_runs AS r WHERE r.tenant_id = due.t AND r.run_id = ANY (runs))
      ORDER BY open.session_id FOR UPDATE;
    PERFORM clockgrove.end_forgotten_runs(due.t, runs, true);
    PERFORM clockgrove.scrub_run_documents(due.t, runs);
    PERFORM clockgrove.erase_unclaimed_prompts(due.t, due.w, statement_timestamp() - interval '15 minutes');
    UPDATE clockgrove.media_forgettings AS f SET swept_at = statement_timestamp()
     WHERE (f.tenant_id, f.world_id, f.object_id) = (due.t, due.w, due.thing);
  END LOOP;
  RETURN QUERY SELECT kept.storage_key FROM clockgrove.artifact_references AS kept
    WHERE kept.erased_at IS NOT NULL AND kept.storage_key IS NOT NULL LIMIT 100;
END $$;
REVOKE ALL ON FUNCTION clockgrove.sweep_forgotten_media() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.sweep_forgotten_media() TO clockgrove_runtime;

-- Records that erased artifacts' objects are gone from the bucket.
CREATE FUNCTION clockgrove.erased_objects_deleted(keys text[]) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.artifact_references AS kept SET storage_key = NULL
   WHERE kept.erased_at IS NOT NULL AND kept.storage_key = ANY (keys)
$$;
REVOKE ALL ON FUNCTION clockgrove.erased_objects_deleted(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.erased_objects_deleted(text[]) TO clockgrove_runtime;

-- A batch checks the forgetting epoch, and holds an item it brings.
CREATE OR REPLACE FUNCTION clockgrove.commit_place_batch(p_place jsonb, p_acts jsonb, p_failure_stage text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_tenant text := p_place->>'tenantId';
  v_world text := p_place->>'worldId';
  v_timeline text := p_place->>'timelineId';
  v_partition text := p_place->>'partitionId';
  v_state clockgrove.partition_states%ROWTYPE;
  v_head bigint;
  v_epoch integer;
  v_content text;
  v_act jsonb;
  v_begun jsonb;
  v_results jsonb := '[]'::jsonb;
BEGIN
  IF v_tenant IS NULL OR v_world IS NULL OR v_timeline IS NULL OR v_partition IS NULL
     OR jsonb_typeof(p_acts) IS DISTINCT FROM 'array' OR jsonb_array_length(p_acts) = 0
     OR p_place->>'generation' IS NULL OR p_place->>'revision' IS NULL
     OR p_place->>'headSequence' IS NULL THEN
    RAISE EXCEPTION 'malformed place batch' USING ERRCODE = '22023';
  END IF;
  IF p_failure_stage IS NOT NULL AND p_failure_stage <> 'before-commit' THEN
    RAISE EXCEPTION 'unknown place batch failure stage' USING ERRCODE = '22023';
  END IF;
  -- The place is read and locked under the first act's authorization, as its lone command would.
  PERFORM set_config('app.tenant_id', v_tenant, true),
          set_config('lock_timeout', coalesce(p_place->>'lockTimeoutMs', '3000') || 'ms', true),
          set_config('app.principal_id', p_acts#>>'{0,authority,principalId}', true),
          set_config('app.privacy_ceiling', p_acts#>>'{0,authority,privacyCeiling}', true),
          set_config('app.caller_kind', coalesce(p_acts#>>'{0,authority,callerKind}', ''), true),
          set_config('app.authentication_method',
            coalesce(p_acts#>>'{0,authority,authenticationMethod}', ''), true);
  SELECT head.head_sequence, head.routing_epoch INTO v_head, v_epoch
    FROM clockgrove.timeline_partitions AS head
   WHERE head.tenant_id = v_tenant AND head.timeline_id = v_timeline AND head.partition_id = v_partition
   FOR UPDATE;
  SELECT * INTO v_state FROM clockgrove.partition_states AS state
   WHERE state.tenant_id = v_tenant AND state.world_id = v_world AND state.timeline_id = v_timeline
     AND state.partition_id = v_partition
   FOR UPDATE;
  IF NOT FOUND OR v_head IS NULL THEN
    RAISE EXCEPTION 'journal route not found' USING ERRCODE = 'CG005';
  END IF;
  -- Heads and state first, then world and timeline, in the order a lone command takes them.
  -- A rule control or ecology intervention orders its event with physical commands in every
  -- partition of the world, so a batch holding one takes the world row as its lone command would.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_acts) AS acts(act)
              WHERE act->>'commandType' IN ('DisableRule', 'EnableRule', 'EcologyIntervention')) THEN
    PERFORM 1 FROM clockgrove.worlds AS world
      JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id)
     WHERE world.tenant_id = v_tenant AND world.world_id = v_world AND timeline.timeline_id = v_timeline
       AND world.lifecycle_status = 'ready' AND timeline.state = 'active' AND timeline.kind = 'live'
     FOR NO KEY UPDATE OF world FOR SHARE OF timeline;
  ELSE
    PERFORM 1 FROM clockgrove.worlds AS world
      JOIN clockgrove.timelines AS timeline USING (tenant_id, world_id)
     WHERE world.tenant_id = v_tenant AND world.world_id = v_world AND timeline.timeline_id = v_timeline
       AND world.lifecycle_status = 'ready' AND timeline.state = 'active' AND timeline.kind = 'live'
     FOR SHARE OF world, timeline;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'journal route not found' USING ERRCODE = 'CG005';
  END IF;
  SELECT installation.content_hash INTO v_content
    FROM clockgrove_birth.pack_installations AS installation
   WHERE installation.tenant_id = v_tenant AND installation.world_id = v_world;
  IF v_state.clock_owner_generation::text IS DISTINCT FROM p_place->>'generation'
     OR v_state.revision::text IS DISTINCT FROM p_place->>'revision'
     OR v_head::text IS DISTINCT FROM p_place->>'headSequence'
     OR v_content IS DISTINCT FROM p_place->>'packContentHash'
     -- What can change without a new revision or head: an eventless chunk's continuation, the policy.
     OR v_state.continuation_hash IS DISTINCT FROM p_place->>'continuationHash'
     OR v_state.continuation_command_id IS DISTINCT FROM p_place->>'continuationCommandId'
     -- By value: the owner names a policy it wrote itself as its own canonical JSON.
     OR v_state.clock_policy IS DISTINCT FROM (p_place->>'clockPolicy')::jsonb
     OR (p_place ? 'routingEpoch' AND v_epoch::text IS DISTINCT FROM p_place->>'routingEpoch') THEN
    RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
      DETAIL = jsonb_build_object('generation', v_state.clock_owner_generation::text,
        'revision', v_state.revision::text, 'headSequence', v_head::text)::text;
  END IF;
  -- An actor's learned cognition changes only with one of these events, whose sequence only grows,
  -- or when the world forgets a deleted thing, whose count only grows: so their sum tells either.
  -- Read as the world's owner reads it; each act below installs its own caller again.
  IF p_place ? 'learned' THEN
    PERFORM set_config('app.privacy_ceiling', p_acts#>>'{0,authority,ownerCeiling}', true),
            set_config('app.world_step', v_world, true),
            set_config('app.world_step_timeline', v_timeline, true);
    IF EXISTS (
      SELECT 1 FROM jsonb_to_recordset(p_place->'learned') AS held(actor_id text, version text)
       WHERE held.version IS DISTINCT FROM (
         SELECT (coalesce(max(learned.actor_sequence), 0) + clockgrove.media_epoch(v_tenant, v_world))::text
           FROM clockgrove.cognitive_events AS learned
          WHERE learned.tenant_id = v_tenant AND learned.world_id = v_world
            AND learned.timeline_id = v_timeline AND learned.actor_id = held.actor_id
            AND learned.event_type = ANY (ARRAY['BeliefRevised'::text, 'ConsolidationRecorded'::text,
              'EpisodeAccessibilityChanged'::text, 'EpisodeRecorded'::text]))
    ) THEN
      RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
        DETAIL = jsonb_build_object('revision', v_state.revision::text)::text;
    END IF;
  END IF;
  FOR v_act IN SELECT act FROM jsonb_array_elements(p_acts) AS acts(act) LOOP
    -- The fence above holds for this place only: every act must target it.
    IF v_act#>>'{begin,target,tenantId}' IS DISTINCT FROM v_tenant
       OR v_act#>>'{begin,target,worldId}' IS DISTINCT FROM v_world
       OR v_act#>>'{begin,target,timelineId}' IS DISTINCT FROM v_timeline
       OR v_act#>>'{begin,route,partitionId}' IS DISTINCT FROM v_partition THEN
      RAISE EXCEPTION 'place act outside its place' USING ERRCODE = '22023';
    END IF;
    PERFORM set_config('app.principal_id', v_act#>>'{authority,principalId}', true),
            set_config('app.privacy_ceiling', v_act#>>'{authority,privacyCeiling}', true),
            set_config('app.world_step', '', true), set_config('app.world_step_timeline', '', true),
            set_config('app.caller_kind', coalesce(v_act#>>'{authority,callerKind}', ''), true),
            set_config('app.authentication_method',
              coalesce(v_act#>>'{authority,authenticationMethod}', ''), true);
    IF v_act#>>'{authority,correlationId}' IS NOT NULL THEN
      PERFORM set_config('application_name', v_act#>>'{authority,correlationId}', true);
    END IF;
    PERFORM set_config('app.trace_id', coalesce(v_act#>>'{authority,traceId}', ''), true);
    v_begun := clockgrove.begin_command(decode(v_act->>'commandBytes', 'hex'),
      (v_act->'begin') || '{"withoutRows": true}'::jsonb);
    IF v_begun->>'status' IS DISTINCT FROM 'begun' THEN
      RAISE EXCEPTION 'place act already decided' USING ERRCODE = 'CG041',
        DETAIL = v_act#>>'{begin,commandId}';
    END IF;
    IF v_begun#>>'{aggregate,revision}' IS DISTINCT FROM v_act->>'basisRevision' THEN
      RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
        DETAIL = jsonb_build_object('revision', v_begun#>>'{aggregate,revision}')::text;
    END IF;
    -- The memberships read here stay locked until the batch commits, as a lone visitor command's do.
    IF v_act ? 'visitor' AND NOT clockgrove.visitor_authorized(v_tenant, v_world, v_timeline, v_partition,
         v_act#>>'{begin,route,spaceId}', v_act#>>'{visitor,membershipId}', v_act#>>'{visitor,personaId}',
         ARRAY(SELECT jsonb_array_elements_text(v_act#>'{visitor,roles}'))) THEN
      RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
        DETAIL = v_act#>>'{begin,commandId}';
    END IF;
    IF v_act ? 'reached' AND EXISTS (
         SELECT 1 FROM jsonb_to_recordset(v_act->'reached') AS other(event_id text, authorized boolean)
          WHERE other.authorized IS DISTINCT FROM clockgrove.visitor_authorized(v_tenant, v_world,
            v_timeline, v_partition, v_act#>>'{begin,route,spaceId}', v_act#>>'{visitor,membershipId}',
            v_act#>>'{visitor,personaId}', NULL, other.event_id)) THEN
      RAISE EXCEPTION 'place_stale' USING ERRCODE = 'CG040',
        DETAIL = jsonb_build_object('revision', v_begun#>>'{aggregate,revision}')::text;
    END IF;
    -- An item is erased under this lock (`PostgreSqlMediaItems`), so it is brought first or not at all.
    IF v_act ? 'bringing' THEN
      PERFORM pg_advisory_xact_lock_shared(hashtextextended(
        'media_desk_items/' || v_tenant || '/' || v_world || '/' || (v_act#>>'{bringing,item}'), 1926));
    END IF;
    IF v_act ? 'bringing' AND NOT EXISTS (
         SELECT 1 FROM clockgrove.media_desk_items AS desk
          WHERE desk.tenant_id = v_tenant AND desk.world_id = v_world
            AND desk.item_id = v_act#>>'{bringing,item}' AND desk.kind = v_act#>>'{bringing,kind}'
            AND desk.state IN ('kept', 'words') AND desk.principal_id = clockgrove.runtime_principal_id()
            AND encode(sha256(convert_to(desk.words, 'UTF8')), 'hex') = v_act#>>'{bringing,wordsSha256}') THEN
      RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
        DETAIL = v_act#>>'{begin,commandId}';
    END IF;
    -- What an act named and its owner did not find is refused; one that has come since runs alone.
    IF v_act#>'{absent,item}' IS NOT NULL AND EXISTS (
         SELECT 1 FROM clockgrove.media_desk_items AS desk
          WHERE desk.tenant_id = v_tenant AND desk.world_id = v_world
            AND desk.item_id = v_act#>>'{absent,item}' AND desk.state IN ('kept', 'words')
            AND desk.principal_id = clockgrove.runtime_principal_id()) THEN
      RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
        DETAIL = v_act#>>'{begin,commandId}';
    END IF;
    IF v_act#>'{absent,lead}' IS NOT NULL THEN
      PERFORM set_config('app.privacy_ceiling', v_act#>>'{authority,ownerCeiling}', true),
              set_config('app.world_step', v_world, true),
              set_config('app.world_step_timeline', v_timeline, true);
      -- As `readWitnessedLead` reads it.
      IF EXISTS (
           SELECT 1 FROM clockgrove.cognitive_events AS perceived
             JOIN clockgrove.events AS offered ON offered.tenant_id = perceived.tenant_id
              AND offered.event_id = perceived.payload->>'sourceEventId'
            WHERE perceived.tenant_id = v_tenant AND perceived.world_id = v_world
              AND perceived.timeline_id = v_timeline
              AND perceived.actor_id = v_act#>>'{absent,lead,recipientId}'
              AND perceived.event_id = v_act#>>'{absent,lead,perceptionId}'
              AND perceived.event_type = 'PerceptionRecorded' AND perceived.schema_version = 2
              AND perceived.payload->>'sourceEventType' = 'social.lead-offered'
              AND perceived.payload->>'detailLevel' = 'full'
              AND perceived.payload->'perceived'->>'actorId' = v_act#>>'{absent,lead,guideId}'
              AND perceived.payload->'perceived'->>'targetId' = v_act#>>'{absent,lead,recipientId}'
              AND offered.world_id = v_world AND offered.timeline_id = v_timeline
              AND offered.partition_id = v_partition
              AND offered.command_id = v_act#>>'{absent,lead,invitationId}'
              AND offered.event_type = 'social.lead-offered') THEN
        RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
          DETAIL = v_act#>>'{begin,commandId}';
      END IF;
      PERFORM set_config('app.privacy_ceiling', v_act#>>'{authority,privacyCeiling}', true),
              set_config('app.world_step', '', true), set_config('app.world_step_timeline', '', true);
    END IF;
    IF v_act ? 'proposal' THEN
      PERFORM 1 FROM clockgrove.run_steps AS step
        JOIN clockgrove.agent_runs AS run USING (tenant_id, run_id, session_id)
        JOIN clockgrove.conversation_sessions AS session USING (tenant_id, session_id)
       WHERE step.tenant_id = v_tenant AND step.evaluation_id = v_act#>>'{proposal,evaluationId}'
         AND step.kind = 'policy_evaluation' AND step.outcome_code = 'evaluated'
         AND step.status = 'succeeded' AND step.policy_proposal_hash = v_act#>>'{proposal,hash}'
         AND run.world_id = v_world AND run.timeline_id = v_timeline AND run.partition_id = v_partition
         AND run.actor_id = v_act#>>'{proposal,actorId}'
         AND run.principal_id = clockgrove.runtime_principal_id()
         AND session.actor_id = run.actor_id AND session.world_id = run.world_id
         AND session.timeline_id = run.timeline_id AND session.state IN ('active', 'archived')
         AND clockgrove.runtime_actor_memory_reader(session.tenant_id, session.world_id,
           session.timeline_id, session.actor_id)
         FOR NO KEY UPDATE OF session;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'place act must run alone' USING ERRCODE = 'CG041',
          DETAIL = v_act#>>'{begin,commandId}';
      END IF;
    END IF;
    -- What the act's routine decisions read, under the world owner's ceiling, before its append.
    IF v_act ? 'cognition' THEN
      PERFORM set_config('app.privacy_ceiling', v_act#>>'{authority,ownerCeiling}', true),
              set_config('app.world_step', v_world, true),
              set_config('app.world_step_timeline', v_timeline, true);
      INSERT INTO clockgrove.decision_utility_inputs
        (tenant_id, timeline_id, partition_id, command_id, draft_index, principal_id,
         authority_decision_id, document, input_hash)
      SELECT v_tenant, v_timeline, v_partition, v_act#>>'{begin,commandId}', (capture.ordinal - 1)::integer,
             v_act#>>'{authority,principalId}', v_act#>>'{begin,authorityDecision,authorityDecisionId}',
             (capture.item->>'document')::json, capture.item->>'hash'
        FROM jsonb_array_elements(v_act#>'{cognition,captures}') WITH ORDINALITY AS capture(item, ordinal);
      INSERT INTO clockgrove.decision_cognition_reads
        (tenant_id, timeline_id, partition_id, command_id, draft_index, object_id, simulation_time,
         privacy_class, document_version, document, reads_hash, principal_id, authority_decision_id)
      SELECT v_tenant, v_timeline, v_partition, v_act#>>'{begin,commandId}', item.draft_index,
             item.object_id, item.simulation_time::bigint, 'private_cognition', item.document_version,
             item.document, item.reads_hash, v_act#>>'{authority,principalId}',
             v_act#>>'{begin,authorityDecision,authorityDecisionId}'
        FROM jsonb_to_recordset(v_act#>'{cognition,records}') AS item(draft_index integer,
             object_id text, simulation_time text, document_version integer, document jsonb,
             reads_hash text);
      PERFORM set_config('app.privacy_ceiling', v_act#>>'{authority,privacyCeiling}', true),
              set_config('app.world_step', '', true), set_config('app.world_step_timeline', '', true);
    END IF;
    -- What a visitor sensed or heard is private evidence, appended under that ceiling alone.
    IF v_act->'evidence' = 'true'::jsonb THEN
      PERFORM set_config('app.privacy_ceiling',
        '{"version":1,"allowedCategories":["public_scene","operator_evidence"]}', true);
    END IF;
    v_results := v_results || jsonb_build_array(clockgrove.append_command(v_act->'append'));
    IF v_act->'evidence' = 'true'::jsonb THEN
      PERFORM set_config('app.privacy_ceiling', v_act#>>'{authority,privacyCeiling}', true);
    END IF;
    -- A clock control's policy, in the transaction that appends its change, as a lone command writes it.
    IF v_act ? 'clockPolicy' THEN
      UPDATE clockgrove.partition_states SET clock_policy = v_act->'clockPolicy'
       WHERE tenant_id = v_tenant AND timeline_id = v_timeline AND partition_id = v_partition;
    END IF;
    -- The graph its committed events project, as the world's system principal (issue 543).
    IF v_act ? 'graph' THEN
      PERFORM set_config('app.principal_id', 'system:world:' || v_world, true),
              set_config('app.privacy_ceiling', '{"version":1,"allowedCategories":["public_scene"]}', true);
      PERFORM clockgrove.project_world_graph(v_tenant, v_world, v_timeline, v_act->'graph');
    END IF;
  END LOOP;
  IF p_failure_stage = 'before-commit' THEN
    RAISE EXCEPTION 'injected failure before place batch commit';
  END IF;
  RETURN v_results;
END;
$$;

