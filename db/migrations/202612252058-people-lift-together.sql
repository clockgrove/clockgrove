-- What people know, how tired they are and what they lift together are the world's events (issue 2183).
SET check_function_bodies = false;

CREATE OR REPLACE FUNCTION clockgrove.visitor_denial_known(p_denial text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT p_denial = ANY (ARRAY['entry-denied','not-joined','policy-denied','not-yours','unavailable','anchored','space-only',
    'invalid-input','invalid-crossing','wrong-placement','not-held','inaccessible','full','gift-refused','absent','group','unknown-target',
    'unknown-use','same-object','tool-unreachable','target-unreachable','tool-unsupported','target-unsupported',
    'missing-physics','unusable','already-opened','too-dark','not-light','state-condition',
    'not-media','unplayable','no-player',
    'too-much','does-not-fit','too-laden','too-wide','no-footing','too-heavy-for-way','out-of-reach','unsteady',
    'know-how','tired','not-known','already-known','nothing-to-learn','same-person','not-present','not-asked',
    'already-asked','enough-asked','one-is-enough','already-lifting','not-ready','not-together'])
$$;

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
      || CASE WHEN (e.event_type = 'visitor.sense' AND e.payload->>'kind' = 'light-changed')
        OR e.privacy_class = 'public_scene' AND e.event_type = ANY (ARRAY[
        'VisitorTransition',
        'visitor.brought',
        'visitor.commons',
        'visitor.mobility',
        'visitor.referee',
        'visitor.use',
        'visitor.withdrawn',
        'amount.divided',
        'amount.joined',
        'amount.made',
        'amount.settled',
        'asset.bound',
        'asset.rebound',
        'asset.unbound',
        'belief.acted',
        'boundary.departed',
        'boundary.returned',
        'character.arrived',
        'character.called',
        'character.left',
        'character.turned',
        'claim.lapsed',
        'claim.tended',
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
        'exchange.ended',
        'exchange.opened',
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
        'lift.answered',
        'lift.asked',
        'lift.carried',
        'lift.raised',
        'lift.set-down',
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
        'object.restored',
        'object.retired',
        'object.settled',
        'order.arrived',
        'order.given',
        'order.held',
        'order.moved',
        'order.reported',
        'order.stopped',
        'order.told',
        'order.tried',
        'ownership.allowed',
        'ownership.passed',
        'person.learned',
        'person.worked',
        'plot.claimed',
        'plot.cleared',
        'plot.granted',
        'plot.planted',
        'plot.released',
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
        'trade.declined',
        'trade.offered',
        'trade.settled',
        'trade.withdrawn',
        'weather.changed',
        'weather.transitioned',
        'wellbeing.integrated'
      ]) THEN jsonb_build_object('physical',jsonb_build_object(
        'commandId',e.command_id,'payload',e.payload,'payloadHash',e.payload_hash,'schemaVersion',e.schema_version,
        'eventBytes',CASE WHEN convert_from(e.event_bytes,'UTF8')::jsonb->>'privacyClass' = e.privacy_class
          THEN convert_from(e.event_bytes,'UTF8') ELSE NULL END)) ELSE '{}'::jsonb END END
  FROM clockgrove.timeline_partitions x
  LEFT JOIN clockgrove.events e ON (e.tenant_id,e.world_id,e.timeline_id,e.partition_id)=(t,w,tl,p)
    AND e.partition_sequence >= first_sequence
    AND (last_sequence IS NULL OR e.partition_sequence <= last_sequence)
  WHERE (x.tenant_id,x.world_id,x.timeline_id,x.partition_id)=(t,w,tl,p)
  ORDER BY e.partition_sequence;
END
$$;

CREATE OR REPLACE FUNCTION clockgrove.brought_media_words(t text, w text, tl text, played_event text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.played_media_words(t, w, played.event_id)
    FROM clockgrove.events AS played
    LEFT JOIN LATERAL clockgrove.public_graph_fork_cut(t, w, tl) AS cut ON cut.partition_id = played.partition_id
   WHERE (played.tenant_id, played.world_id, played.timeline_id, played.event_id) = (t, w, tl, played_event)
     AND played.event_type = 'visitor.media' AND played.privacy_class = 'public_scene'
     AND clockgrove.runtime_can_access(t, 'public_scene')
     AND clockgrove.runtime_space_caller(t, w, tl, played.space_id)
     AND played.payload ->> 'spaceId' = coalesce((
       WITH RECURSIVE stood(persona_id, sequence, room) AS (
         SELECT m.persona_id, placed.partition_sequence, placed.room
           FROM clockgrove.world_memberships AS m
          CROSS JOIN LATERAL (
            SELECT visit.partition_sequence,
                   CASE WHEN visit.payload ->> 'kind' = 'left' THEN NULL ELSE visit.payload ->> 'spaceId' END AS room
              FROM clockgrove.events AS visit
             WHERE (visit.tenant_id, visit.world_id, visit.partition_id, visit.space_id, visit.principal_id)
                 = (t, w, played.partition_id, played.space_id, m.principal_id)
               AND visit.attribution ->> 'worldMembershipId' = m.membership_id
               AND visit.attribution ->> 'personaId' = m.persona_id
               AND visit.event_type = 'VisitorTransition' AND visit.privacy_class = 'public_scene'
               AND visit.partition_sequence < played.partition_sequence
               AND (visit.timeline_id = tl
                 OR (visit.timeline_id = cut.parent_timeline_id AND visit.partition_sequence <= cut.head_sequence))
             ORDER BY visit.partition_sequence DESC LIMIT 1) AS placed
          WHERE (m.tenant_id, m.world_id, m.timeline_id, m.space_id, m.principal_id)
              = (t, w, coalesce(cut.parent_timeline_id, tl), played.space_id, clockgrove.runtime_principal_id())
            AND clockgrove.membership_in_force(m)
         UNION ALL
         -- Whoever bears a thing with others goes with it, though another of them led the way: but only
         -- from the room it left, since someone else may use their persona there.
         SELECT stood.persona_id, borne.partition_sequence, borne.room
           FROM stood
          CROSS JOIN LATERAL (
            SELECT lift.partition_sequence, carried.room
              FROM clockgrove.events AS lift
             CROSS JOIN LATERAL (
               SELECT max(field #>> '{1,1}') FILTER (WHERE field ->> 0 = 'fromSpaceId') AS origin,
                      max(field #>> '{1,1}') FILTER (WHERE field ->> 0 = 'spaceId') AS room
                 FROM jsonb_array_elements(lift.payload #> '{kernelEvent,1}') AS member
                CROSS JOIN LATERAL jsonb_array_elements(
                  CASE WHEN member ->> 0 = 'payload' THEN member #> '{1,1}' END) AS field) AS carried
             WHERE (lift.tenant_id, lift.world_id, lift.partition_id, lift.space_id)
                 = (t, w, played.partition_id, played.space_id)
               AND lift.event_type = 'lift.carried' AND lift.privacy_class = 'public_scene'
               AND lift.partition_sequence > stood.sequence
               AND lift.partition_sequence < played.partition_sequence
               AND (lift.timeline_id = tl
                 OR (lift.timeline_id = cut.parent_timeline_id AND lift.partition_sequence <= cut.head_sequence))
               AND carried.origin = stood.room
               AND EXISTS (SELECT FROM jsonb_array_elements(lift.payload #> '{kernelEvent,1}') AS member
                 CROSS JOIN LATERAL jsonb_array_elements(
                   CASE WHEN member ->> 0 = 'payload' THEN member #> '{1,1}' END) AS field
                 CROSS JOIN LATERAL jsonb_array_elements(
                   CASE WHEN field ->> 0 = 'bearers' THEN field #> '{1,1}' END) AS bearer
                 CROSS JOIN LATERAL jsonb_array_elements(bearer -> 1) AS named
                 WHERE named ->> 0 = 'personaId' AND named #>> '{1,1}' = stood.persona_id)
             ORDER BY lift.partition_sequence LIMIT 1) AS borne)
       SELECT stood.room FROM stood ORDER BY stood.sequence DESC LIMIT 1), played.space_id)
$$;

-- The membership roles of the visitor whom `placed` last placed, while they may still visit: a thing may
-- be kept from a role, and whoever bears it with others is judged by their own (issue 2183). On a branch
-- they are those its cut captured. Answers only a world's step or a command's own check, and locks the
-- membership, as `visitor_authorized` does.
CREATE OR REPLACE FUNCTION clockgrove.placed_visitor_roles(t text, w text, tl text, p text, s text, placed text) RETURNS text[]
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  WITH visit AS MATERIALIZED (
    SELECT e.principal_id, e.attribution ->> 'worldMembershipId' AS membership_id, e.attribution ->> 'personaId' AS persona_id,
           coalesce(l.parent_timeline_id, tl) AS live_id, l.kind, f.physical_members #> ARRAY[s, e.principal_id, 'roles'] AS captured
      FROM clockgrove.timelines AS l
      JOIN clockgrove.events AS e ON e.tenant_id = t AND e.world_id = w AND e.partition_id = p AND e.space_id = s
       AND e.event_id = placed AND e.event_type = 'VisitorTransition'
       AND e.timeline_id IN (tl, l.parent_timeline_id)
      LEFT JOIN clockgrove.fork_manifests AS f ON f.tenant_id = t AND f.world_id = w
       AND f.branch_timeline_id = tl AND f.parent_timeline_id = l.parent_timeline_id
     WHERE t = clockgrove.runtime_tenant_id() AND (l.tenant_id, l.world_id, l.timeline_id) = (t, w, tl)
       AND clockgrove.visitor_authorized(t, w, tl, p, s, NULL, NULL, NULL, placed))
  SELECT CASE WHEN visit.kind = 'branch' THEN ARRAY(SELECT jsonb_array_elements_text(visit.captured)) ELSE m.roles END
    FROM visit
    JOIN clockgrove.world_memberships AS m
      ON (m.tenant_id, m.world_id, m.timeline_id, m.space_id, m.principal_id, m.membership_id, m.persona_id)
       = (t, w, visit.live_id, s, visit.principal_id, visit.membership_id, visit.persona_id)
   WHERE clockgrove.membership_in_force(m)
$$;
REVOKE ALL ON FUNCTION clockgrove.placed_visitor_roles(text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.placed_visitor_roles(text,text,text,text,text,text) TO clockgrove_runtime;
