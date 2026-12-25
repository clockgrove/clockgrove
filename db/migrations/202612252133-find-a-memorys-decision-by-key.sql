-- What a chunk of a world's time writes to its characters' memory is checked against the one row it cites,
-- found by its key (issue 2298). The rest of that row is compared after it is found: as conditions of the
-- search, its world and actor let PostgreSQL read the world's every decision, or the actor's whole
-- stream, for each row written.

ALTER POLICY cognitive_event_belief_reviser ON clockgrove.cognitive_events WITH CHECK (((((event_type = 'BeliefRevised'::text) AND (schema_version = 2)) OR ((event_type = ANY (ARRAY['ConsolidationRecorded'::text, 'EpisodeAccessibilityChanged'::text])) AND (schema_version = 1))) AND clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND COALESCE(( SELECT ((decision.outcome = 'allow'::text) AND (decision.world_id = cognitive_events.world_id) AND (decision.timeline_id = cognitive_events.timeline_id))
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = cognitive_events.tenant_id) AND (decision.authority_decision_id = cognitive_events.authority_decision_id) AND (decision.command_id = cognitive_events.command_id))), false)));

ALTER POLICY cognitive_event_episode_former ON clockgrove.cognitive_events WITH CHECK (((event_type = 'EpisodeRecorded'::text) AND clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND COALESCE(( SELECT ((decision.outcome = 'allow'::text) AND (decision.world_id = cognitive_events.world_id) AND (decision.timeline_id = cognitive_events.timeline_id))
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = cognitive_events.tenant_id) AND (decision.authority_decision_id = cognitive_events.authority_decision_id) AND (decision.command_id = cognitive_events.command_id))), false)));

ALTER POLICY cognitive_event_perceiver ON clockgrove.cognitive_events WITH CHECK (((event_type = 'PerceptionRecorded'::text) AND clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND COALESCE(( SELECT ((decision.outcome = 'allow'::text) AND (decision.world_id = cognitive_events.world_id) AND (decision.timeline_id = cognitive_events.timeline_id))
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = cognitive_events.tenant_id) AND (decision.authority_decision_id = cognitive_events.authority_decision_id) AND (decision.command_id = cognitive_events.command_id))), false)));

ALTER POLICY cognitive_event_relationship_reviser ON clockgrove.cognitive_events WITH CHECK (((event_type = 'RelationshipRevised'::text) AND (schema_version = 1) AND clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND COALESCE(( SELECT ((decision.outcome = 'allow'::text) AND (decision.world_id = cognitive_events.world_id) AND (decision.timeline_id = cognitive_events.timeline_id))
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = cognitive_events.tenant_id) AND (decision.authority_decision_id = cognitive_events.authority_decision_id) AND (decision.command_id = cognitive_events.command_id))), false)));

ALTER POLICY cognitive_event_writer ON clockgrove.cognitive_events WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (clockgrove.runtime_principal_id() = ('system:world:'::text || world_id) OR ((world_id, timeline_id) IN (SELECT r.world_id, r.timeline_id FROM clockgrove.runtime_private_timelines() r)) OR ((world_id, timeline_id, actor_id) IN (SELECT r.world_id, r.timeline_id, r.actor_id FROM clockgrove.runtime_private_actors() r))) AND (event_type <> ALL (ARRAY['BeliefRevised'::text, 'ConsolidationRecorded'::text, 'EpisodeAccessibilityChanged'::text, 'RelationshipRevised'::text, 'FieldGuideShared'::text, 'FieldGuideShareRevoked'::text])) AND COALESCE(( SELECT ((decision.outcome = 'allow'::text) AND (decision.world_id = cognitive_events.world_id) AND (decision.timeline_id = cognitive_events.timeline_id) AND COALESCE((((decision.inputs -> 'privacyCeiling'::text) -> 'allowedCategories'::text) ? 'private_cognition'::text), false))
   FROM clockgrove.authority_decisions decision
  WHERE ((decision.tenant_id = cognitive_events.tenant_id) AND (decision.authority_decision_id = cognitive_events.authority_decision_id) AND (decision.command_id = cognitive_events.command_id))), false)));

ALTER POLICY actor_belief_mover ON clockgrove.actor_beliefs WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND COALESCE(( SELECT ((revision.event_type = 'BeliefRevised'::text) AND (revision.schema_version = 2) AND (revision.world_id = actor_beliefs.world_id) AND (revision.timeline_id = actor_beliefs.timeline_id) AND (revision.actor_id = actor_beliefs.actor_id) AND ((revision.payload ->> 'beliefId'::text) = actor_beliefs.belief_id) AND (((revision.payload ->> 'revision'::text))::integer = actor_beliefs.revision) AND (revision.payload = actor_beliefs.payload) AND (((revision.payload ->> 'confidence'::text))::integer = actor_beliefs.confidence) AND ((revision.payload ->> 'status'::text) = actor_beliefs.status) AND (((revision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))
   FROM clockgrove.cognitive_events revision
  WHERE ((revision.tenant_id = actor_beliefs.tenant_id) AND (revision.event_id = actor_beliefs.revision_event_id))), false)));

ALTER POLICY actor_belief_writer ON clockgrove.actor_beliefs WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND COALESCE(( SELECT ((revision.event_type = 'BeliefRevised'::text) AND (revision.schema_version = 2) AND (revision.world_id = actor_beliefs.world_id) AND (revision.timeline_id = actor_beliefs.timeline_id) AND (revision.actor_id = actor_beliefs.actor_id) AND ((revision.payload ->> 'beliefId'::text) = actor_beliefs.belief_id) AND (((revision.payload ->> 'revision'::text))::integer = actor_beliefs.revision) AND (revision.payload = actor_beliefs.payload) AND (((revision.payload ->> 'confidence'::text))::integer = actor_beliefs.confidence) AND ((revision.payload ->> 'status'::text) = actor_beliefs.status) AND (((revision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))
   FROM clockgrove.cognitive_events revision
  WHERE ((revision.tenant_id = actor_beliefs.tenant_id) AND (revision.event_id = actor_beliefs.revision_event_id))), false)));

ALTER POLICY actor_relationship_mover ON clockgrove.actor_relationships WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND COALESCE(( SELECT ((revision.event_type = 'RelationshipRevised'::text) AND (revision.schema_version = 1) AND (revision.world_id = actor_relationships.world_id) AND (revision.timeline_id = actor_relationships.timeline_id) AND (revision.actor_id = actor_relationships.actor_id) AND ((revision.payload ->> 'relationshipId'::text) = actor_relationships.relationship_id) AND (((revision.payload ->> 'revision'::text))::integer = actor_relationships.revision) AND (revision.payload = actor_relationships.payload) AND (((revision.payload ->> 'magnitude'::text))::integer = actor_relationships.magnitude) AND ((revision.payload ->> 'type'::text) = actor_relationships.relationship_type) AND ((revision.payload ->> 'toActorId'::text) = actor_relationships.to_actor_id) AND (((revision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))
   FROM clockgrove.cognitive_events revision
  WHERE ((revision.tenant_id = actor_relationships.tenant_id) AND (revision.event_id = actor_relationships.revision_event_id))), false)));

ALTER POLICY actor_relationship_writer ON clockgrove.actor_relationships WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND COALESCE(( SELECT ((revision.event_type = 'RelationshipRevised'::text) AND (revision.schema_version = 1) AND (revision.world_id = actor_relationships.world_id) AND (revision.timeline_id = actor_relationships.timeline_id) AND (revision.actor_id = actor_relationships.actor_id) AND ((revision.payload ->> 'relationshipId'::text) = actor_relationships.relationship_id) AND (((revision.payload ->> 'revision'::text))::integer = actor_relationships.revision) AND (revision.payload = actor_relationships.payload) AND (((revision.payload ->> 'magnitude'::text))::integer = actor_relationships.magnitude) AND ((revision.payload ->> 'type'::text) = actor_relationships.relationship_type) AND ((revision.payload ->> 'toActorId'::text) = actor_relationships.to_actor_id) AND (((revision.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))
   FROM clockgrove.cognitive_events revision
  WHERE ((revision.tenant_id = actor_relationships.tenant_id) AND (revision.event_id = actor_relationships.revision_event_id))), false)));

ALTER POLICY cognitive_search_writer ON clockgrove.cognitive_search WITH CHECK ((clockgrove.runtime_can_access(tenant_id, privacy_class) AND (principal_id = clockgrove.runtime_principal_id()) AND (principal_id = ('system:world:'::text || world_id)) AND COALESCE(( SELECT ((event.actor_sequence = cognitive_search.actor_sequence) AND (event.schema_version = 2) AND (event.world_id = cognitive_search.world_id) AND (event.timeline_id = cognitive_search.timeline_id) AND (event.actor_id = cognitive_search.actor_id) AND (event.principal_id = cognitive_search.principal_id) AND (((event.event_type = 'BeliefRevised'::text) AND (cognitive_search.source_kind = 'belief'::text) AND ((event.payload ->> 'beliefId'::text) = cognitive_search.source_id) AND (((event.payload ->> 'revision'::text))::integer = cognitive_search.revision)) OR ((event.event_type = 'EpisodeRecorded'::text) AND (cognitive_search.source_kind = 'episode'::text) AND ((event.payload ->> 'episodeId'::text) = cognitive_search.source_id) AND (cognitive_search.revision = 1))) AND (((event.payload -> 'provenance'::text) ->> 'epistemic'::text) = cognitive_search.epistemic) AND (clockgrove.cognitive_search_text(event.event_type, event.payload) = cognitive_search.content) AND (((event.xmin)::text)::bigint = (((pg_current_xact_id())::text)::bigint % '4294967296'::bigint)))
   FROM clockgrove.cognitive_events event
  WHERE ((event.tenant_id = cognitive_search.tenant_id) AND (event.event_id = cognitive_search.event_id))), false)));

DROP INDEX clockgrove.cognitive_events_relationship_history;
CREATE INDEX cognitive_events_relationship_history ON clockgrove.cognitive_events USING btree (tenant_id, world_id, timeline_id, actor_id, ((payload ->> 'relationshipId'::text)), actor_sequence) WHERE ((event_type = 'RelationshipRevised'::text) AND (schema_version = 1));

-- The event ID of an actor's last revision of a relationship at `through` in its stream on a timeline, such
-- as a fork's cut, however many follow it; and those of its episodes of one source event, under whatever ID
-- each was recorded. Row-level security keeps a JSON field from using its index, so these read as the owner
-- and give only IDs, only to a caller that `cognitive_event_reader` lets read them; the caller then reads
-- each row by key (issue 2298).
CREATE FUNCTION clockgrove.actor_relationship_revision_at(t text, w text, tl text, a text, r text, through bigint) RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT c.event_id FROM clockgrove.cognitive_events c
   WHERE clockgrove.runtime_can_access(t,'private_cognition')
     AND (clockgrove.runtime_principal_id()='system:world:'||w
       OR (w,tl) IN (SELECT p.world_id,p.timeline_id FROM clockgrove.runtime_private_timelines() p)
       OR (w,tl,a) IN (SELECT p.world_id,p.timeline_id,p.actor_id FROM clockgrove.runtime_private_actors() p))
     AND c.tenant_id=t AND c.world_id=w AND c.timeline_id=tl AND c.actor_id=a
     AND c.event_type='RelationshipRevised' AND c.schema_version=1
     AND c.payload->>'relationshipId'=r AND c.actor_sequence <= through
   ORDER BY c.actor_sequence DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.actor_relationship_revision_at(text,text,text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.actor_relationship_revision_at(text,text,text,text,text,bigint) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.actor_episodes_of(t text, w text, tl text, a text, source text) RETURNS SETOF text
    LANGUAGE sql STABLE SECURITY DEFINER ROWS 1
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT c.event_id FROM clockgrove.cognitive_events c
   WHERE clockgrove.runtime_can_access(t,'private_cognition')
     AND (clockgrove.runtime_principal_id()='system:world:'||w
       OR (w,tl) IN (SELECT p.world_id,p.timeline_id FROM clockgrove.runtime_private_timelines() p)
       OR (w,tl,a) IN (SELECT p.world_id,p.timeline_id,p.actor_id FROM clockgrove.runtime_private_actors() p))
     AND c.tenant_id=t AND c.world_id=w AND c.timeline_id=tl AND c.actor_id=a
     AND c.event_type='EpisodeRecorded' AND c.payload->>'sourceEventId'=source
$$;
REVOKE ALL ON FUNCTION clockgrove.actor_episodes_of(text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.actor_episodes_of(text,text,text,text,text) TO clockgrove_runtime;
