-- Whose a thing is changes by physical events rule replay reads, and so does putting a broken thing back (issue 2171).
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
        'ownership.allowed',
        'ownership.passed',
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

-- A visitor's act may be refused because the thing is another's.
CREATE OR REPLACE FUNCTION clockgrove.visitor_denial_known(p_denial text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT p_denial = ANY (ARRAY['entry-denied','not-joined','policy-denied','not-yours','unavailable','anchored','space-only',
    'invalid-input','invalid-crossing','wrong-placement','not-held','inaccessible','full','gift-refused','absent','group','unknown-target',
    'unknown-use','same-object','tool-unreachable','target-unreachable','tool-unsupported','target-unsupported',
    'missing-physics','unusable','already-opened','too-dark','not-light','state-condition',
    'not-media','unplayable','no-player',
    'too-much','does-not-fit','too-laden','too-wide','no-footing','too-heavy-for-way','out-of-reach','unsteady'])
$$;

-- A deed done with its owner's yes says so.
CREATE OR REPLACE FUNCTION clockgrove.deed_words(kind text, deed jsonb, confidence integer) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  -- The words of deedWords in packages/contracts/src/deeds.ts, each absent part left out.
  SELECT coalesce(deed #>> '{doer,personId}', 'someone ' || (deed #>> '{doer,height}'), 'someone')
    || ' ' || kind
    || CASE WHEN deed ? 'part' THEN ' some of' ELSE '' END
    || CASE WHEN kind = 'shoved' THEN '' ELSE ' ' || coalesce(deed ->> 'thingId', 'something') END
    || CASE WHEN deed ? 'ownerId' THEN
         CASE WHEN kind = 'shoved' THEN ' ' WHEN kind IN ('gave', 'returned') THEN ' to ' ELSE ' of ' END
           || (deed ->> 'ownerId')
         WHEN kind = 'shoved' THEN ' someone' ELSE '' END
    || CASE WHEN deed ? 'allowed' THEN ' with leave' ELSE '' END
    || coalesce(' in ' || (deed ->> 'placeId'), '')
    || coalesce(' toward ' || (deed #>> '{heard,way}'), '')
    || ' ' || coalesce('told by ' || (deed ->> 'tellerId'), deed ->> 'source')
    || coalesce((
      SELECT string_agg(
        '; ' || part.label || ': ' || coalesce('told by ' || (part.known ->> 'tellerId'), part.known ->> 'source')
          || ', confidence ' || (part.known ->> 'confidence'), '' ORDER BY part.place)
        FROM (VALUES (1, 'who', deed -> 'doer'),
          (2, 'what', deed #> '{details,thingId}'),
          (3, 'whose', deed #> '{details,ownerId}'),
          (4, 'where', deed #> '{details,placeId}'),
          (5, 'sound', deed #> '{details,heard}')) AS part (place, label, known)
       WHERE part.known IS NOT NULL
         AND (part.known ->> 'source' IS DISTINCT FROM deed ->> 'source'
           OR part.known ->> 'tellerId' IS DISTINCT FROM deed ->> 'tellerId'
           OR (part.known ->> 'confidence')::integer <> confidence)), '')
$$;
