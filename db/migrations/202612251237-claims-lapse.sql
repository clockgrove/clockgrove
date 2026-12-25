-- A claim on a plot, a lot or a place lapses when nobody tends it (issue 2194). A world stores its
-- claims as one more section of its state, and none exists until an act opens or tends one.
ALTER TABLE clockgrove_birth.birth_state_sections DROP CONSTRAINT birth_state_sections_section_check;
ALTER TABLE clockgrove_birth.birth_state_sections
    ADD CONSTRAINT birth_state_sections_section_check CHECK ((section = ANY (ARRAY['environment'::text, 'ecology'::text, 'wellbeing'::text, 'lifecycle'::text, 'processes'::text, 'boundaryExchanges'::text, 'surfaces'::text, 'structuralRelationships'::text, 'plots'::text, 'trades'::text, 'claims'::text])));

-- A claim's deadline wakes its world, as a process's or a promise's does.
CREATE OR REPLACE FUNCTION clockgrove.world_process_deadline(p_document jsonb) RETURNS bigint
    LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE
  v_header jsonb;
  v_state jsonb;
  v_processes jsonb;
  v_section text;
  v_field text;
  v_cursor jsonb;
  v_next jsonb;
  v_due bigint;
  v_min bigint;
BEGIN
  SELECT entry->1 INTO v_header
    FROM jsonb_array_elements(p_document->1) AS entry WHERE entry->>0 = 'header';
  SELECT entry->1 INTO v_state
    FROM jsonb_array_elements(v_header->1) AS entry WHERE entry->>0 = 'state';
  FOREACH v_section IN ARRAY ARRAY['processes', 'promises', 'claims'] LOOP
    v_field := CASE WHEN v_section = 'processes' THEN 'nextAt' ELSE 'deadline' END;
    SELECT entry->1 INTO v_processes
      FROM jsonb_array_elements(v_state->1) AS entry WHERE entry->>0 = v_section;
    IF v_processes IS NULL THEN CONTINUE; END IF;
    IF v_processes->>0 IS DISTINCT FROM 'array'
       OR jsonb_typeof(v_processes->1) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'malformed process cursor list' USING ERRCODE = '22023';
    END IF;
    FOR v_cursor IN SELECT value FROM jsonb_array_elements(v_processes->1) LOOP
      IF v_cursor->>0 IS DISTINCT FROM 'record'
         OR jsonb_typeof(v_cursor->1) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'malformed process cursor' USING ERRCODE = '22023';
      END IF;
      SELECT entry->1 INTO v_next
        FROM jsonb_array_elements(v_cursor->1) AS entry WHERE entry->>0 = v_field;
      IF v_section = 'processes' AND v_next = '["null"]'::jsonb THEN CONTINUE; END IF;
      IF v_next IS NULL OR v_next->>0 IS DISTINCT FROM 'bigint'
         OR jsonb_array_length(v_next) <> 2 OR v_next->>1 !~ '^(0|[1-9][0-9]*)$' THEN
        RAISE EXCEPTION 'malformed process deadline' USING ERRCODE = '22023';
      END IF;
      v_due := (v_next->>1)::bigint;
      v_min := least(v_min, v_due);
    END LOOP;
  END LOOP;
  RETURN v_min;
END;
$_$;

-- Rule replay reads the four claim events.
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
