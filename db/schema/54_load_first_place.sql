-- A place with no previous clock owner can be claimed against generation zero. Return the
-- observed generation otherwise, so the caller's normal fenced claim can take over.
CREATE FUNCTION clockgrove.load_first_place(t text, w text, tl text, s text, owner_id text, route text, held text, packs text[])
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  principal text := clockgrove.resolve_ready_clock_principal(t,w,tl,s);
  current_generation bigint;
  current_owner text;
  placement text;
  loaded jsonb;
BEGIN
  IF principal IS NULL THEN RETURN NULL; END IF;
  PERFORM set_config('app.tenant_id',t,true), set_config('app.principal_id',principal,true),
          set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene"]}',true);
  SELECT clock_owner_generation,clock_owner_id INTO STRICT current_generation,current_owner
    FROM clockgrove.partition_states
   WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND space_id=s FOR UPDATE;
  IF route IS NOT NULL THEN
    SELECT seat::text INTO placement FROM clockgrove.owner_placements WHERE tenant_id=t AND route_name=route;
    IF placement IS DISTINCT FROM held THEN RETURN jsonb_build_object('seat',placement); END IF;
  END IF;
  IF current_generation=0 THEN
    UPDATE clockgrove.partition_states SET clock_owner_generation=1, clock_owner_id=owner_id
     WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND space_id=s;
  ELSIF current_generation<>1 OR current_owner IS DISTINCT FROM owner_id THEN
    RETURN jsonb_build_object('observed',current_generation::text);
  END IF;
  PERFORM set_config('app.world_step',w,true), set_config('app.world_step_timeline',tl,true),
          set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene","private_cognition"]}',true);
  SELECT to_jsonb(place) INTO STRICT loaded FROM (
    SELECT state.partition_id, stream.stream_id, principal AS principal_id,
      jsonb_build_object('revision',state.revision::text,'coveredHeadSequence',state.covered_head_sequence::text,
        'simulationTime',state.simulation_time::text,'documentVersion',state.document_version,
        'document',state.document,'rows',clockgrove.read_partition_rows(t,tl,state.partition_id),
        'documentHash',state.document_hash,'stateHash',state.state_hash,'packContentHash',installation.content_hash) AS aggregate,
      state.clock_policy, state.fork_clock_policy, birth.clock_policy AS genesis_clock_policy,
      state.simulation_time::text AS simulation_time, state.clock_policy::text AS clock_policy_text,
      (SELECT payload FROM clockgrove.events WHERE tenant_id=t AND timeline_id=tl
        AND partition_id=state.partition_id AND event_type='ClockPolicyChanged'
        ORDER BY partition_sequence DESC LIMIT 1) AS journal_clock_event,
      state.continuation,state.continuation_hash,state.continuation_command_id,
      installation.pack_id, installation.pack_version, installation.content_hash,
      CASE WHEN installation.content_hash<>ALL(packs) THEN
        ARRAY(SELECT jsonb_build_object('resource_kind',resource_kind,'resource_id',resource_id,
          'resource_version',resource_version,'path',path,'sha256',sha256,'content',encode(content,'base64'))
          FROM clockgrove_birth.pack_artifact_resources
          WHERE tenant_id=t AND pack_id=installation.pack_id AND pack_version=installation.pack_version ORDER BY path)
        END AS resources,
      CASE WHEN installation.content_hash<>ALL(packs) THEN
        (SELECT authoring_declarations->'facts' FROM clockgrove_birth.pack_artifacts
          WHERE tenant_id=t AND pack_id=installation.pack_id AND pack_version=installation.pack_version
            AND content_hash=installation.content_hash)
        END AS facts,
      greatest(state.clock_admitted_horizon,state.simulation_time)::text AS horizon,
      head.head_sequence::text,head.routing_epoch::text,stream.current_sequence::text AS stream_sequence,
      EXISTS (SELECT FROM clockgrove.undo_lines WHERE tenant_id=t AND timeline_id=tl) AS takes_back,
      NOT EXISTS (SELECT FROM clockgrove.partition_state_rows
        WHERE tenant_id=t AND timeline_id=tl AND collection='visitor') AS empty_world,
      ARRAY(SELECT field#>>'{1,1}' FROM clockgrove.partition_state_rows body
        CROSS JOIN LATERAL jsonb_array_elements(body.value->1) field
        WHERE body.tenant_id=t AND body.timeline_id=tl AND body.partition_id=state.partition_id
          AND body.collection='visitor' AND field->>0='placedBy'
          AND clockgrove.visitor_authorized(t,w,tl,state.partition_id,s,NULL,NULL,NULL,field#>>'{1,1}')) AS admitted,
      EXISTS (SELECT FROM clockgrove.waiting_acts WHERE tenant_id=t AND world_id=w AND timeline_id=tl
        AND space_id=s AND (settled_at IS NULL OR refusal IS NOT NULL)) AS waiting,
      (SELECT jsonb_build_object('document_version',document_version,'document',document,'cognition_hash',cognition_hash)
         FROM clockgrove.partition_cognition WHERE tenant_id=t AND timeline_id=tl AND partition_id=state.partition_id) AS cognition,
      ARRAY(SELECT to_jsonb(pending) FROM (
        SELECT schedule_id,idempotency_key,owner_partition_id,due_at::text,priority::text,tie_break_key,
          kind,payload_version,catch_up_class,supersedes,item,item_hash
          FROM clockgrove.partition_schedules schedule
         WHERE tenant_id=t AND timeline_id=tl AND partition_id=state.partition_id AND status='pending'
         ORDER BY schedule.due_at,schedule.priority,schedule.tie_break_key) pending) AS schedules,
      ARRAY(SELECT jsonb_build_object('objectId',payload->>'objectId','mediaId',payload->>'mediaId',
          'mediaKind',payload->>'mediaKind','personaId',payload->>'personaId')
        FROM clockgrove.journal_events e WHERE tenant_id=t AND world_id=w AND timeline_id=tl
          AND partition_id=state.partition_id AND space_id=s AND event_type='visitor.brought'
          AND NOT EXISTS (SELECT FROM clockgrove.taken_back gone WHERE gone.tenant_id=t AND gone.timeline_id=tl
            AND gone.partition_id=state.partition_id AND gone.after_sequence<e.partition_sequence AND gone.through_sequence>=e.partition_sequence)
          AND NOT EXISTS (SELECT FROM clockgrove.events gone WHERE gone.tenant_id=t AND gone.world_id=w
            AND gone.timeline_id=tl AND gone.event_type='visitor.withdrawn' AND gone.payload->>'objectId'=e.payload->>'objectId')
        ORDER BY partition_sequence) AS brought
    FROM clockgrove.partition_states state
    JOIN clockgrove.timeline_partitions head USING (tenant_id,world_id,timeline_id,partition_id,space_id)
    JOIN clockgrove.streams stream USING (tenant_id,world_id,timeline_id,partition_id,space_id)
    JOIN clockgrove.timelines timeline USING (tenant_id,world_id,timeline_id)
    LEFT JOIN clockgrove_birth.world_birth_states birth USING (tenant_id,world_id,timeline_id)
    JOIN clockgrove_birth.pack_installations installation USING (tenant_id,world_id)
    WHERE state.tenant_id=t AND state.world_id=w AND state.timeline_id=tl AND state.space_id=s AND timeline.kind='live'
  ) place;
  RETURN loaded;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.load_first_place(text,text,text,text,text,text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.load_first_place(text,text,text,text,text,text,text,text[]) TO clockgrove_runtime;
