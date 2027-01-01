-- Every private world draws its own streams, so no town hands on a cursor.
CREATE OR REPLACE FUNCTION clockgrove.start_private_world(
  auth jsonb, seed jsonb, command_bytes bytea, journal jsonb, shared jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  t text := auth->>'tenantId';
  principal text := auth->>'principalId';
  w text := seed->>'worldId';
  tl text := seed->>'timelineId';
  town text := seed#>>'{from,townWorldId}';
  person text := seed#>>'{keeper,personId}';
  pack text := seed#>>'{artifact,packId}';
  ver text := seed#>>'{artifact,version}';
  digest text := seed#>>'{artifact,contentHash}';
  cmd text := journal->>'commandId';
  decision text := journal#>>'{authorityDecision,authorityDecisionId}';
  opening jsonb := seed->'opening';
  installed text;
  answer text;
  previous jsonb;
BEGIN
  PERFORM set_config('app.tenant_id',t,true);
  PERFORM clockgrove.install_place_caller(auth);
  IF auth ? 'correlationId' THEN PERFORM set_config('application_name',auth->>'correlationId',true); END IF;

  BEGIN
    answer := clockgrove.admit_world(t,w,tl,seed->>'caseId',seed->>'requestHash',
                                    person,(seed#>>'{keeper,guest}')::boolean);
    IF answer = 'limit' THEN
      RETURN jsonb_build_object('status',answer,'worlds',clockgrove.my_kept_worlds(t));
    ELSIF answer = 'started' THEN
      SELECT jsonb_build_object('tenantId',t,'caseId',i.case_id,'installationId',i.installation_id,
          'packId',i.pack_id,'packVersion',i.pack_version,'contentHash',i.content_hash,
          'worldId',i.world_id,'timelineId',b.timeline_id,'lifecycleStatus',world.lifecycle_status)
        INTO STRICT previous
        FROM clockgrove_birth.pack_installations i
        JOIN clockgrove_birth.world_birth_states b USING (tenant_id,world_id)
        JOIN clockgrove.worlds world USING (tenant_id,world_id)
       WHERE i.tenant_id=t AND i.case_id=seed->>'caseId'
         AND b.birth_version=(seed->>'birthVersion')::integer;
      RETURN jsonb_build_object('status',answer,'world',previous);
    ELSIF answer <> 'admitted' THEN
      RETURN jsonb_build_object('status',answer);
    END IF;
    -- Roll back provisional admission before asking for missing inputs.
    IF shared IS NULL AND NOT EXISTS (
      SELECT FROM clockgrove_birth.pack_births b
       WHERE (b.tenant_id,b.pack_id,b.pack_version)=(t,pack,ver)
    ) THEN RAISE EXCEPTION 'store pack' USING ERRCODE='CG347'; END IF;
    IF shared IS NOT NULL THEN
      INSERT INTO clockgrove_birth.pack_artifacts
        (tenant_id,pack_id,pack_version,content_hash,engine_compatibility,resource_manifest_hash,
         asset_manifest_hash,migration_set_hash,build_tool_version,authoring_declarations)
      VALUES (t,pack,ver,digest,seed#>>'{artifact,engineCompatibility}',seed#>>'{artifact,resourceManifestHash}',
              seed#>>'{artifact,assetManifestHash}',seed#>>'{artifact,migrationSetHash}',
              seed#>>'{artifact,buildToolVersion}',shared->'authoringDeclarations')
      ON CONFLICT DO NOTHING;
      IF FOUND THEN
        INSERT INTO clockgrove_birth.pack_artifact_resources
          (tenant_id,pack_id,pack_version,resource_kind,resource_id,resource_version,path,sha256,content)
        SELECT t,pack,ver,kind,id,version,path,sha256,decode(content,'base64')
          FROM jsonb_to_recordset(shared->'resources')
            AS resource(kind text,id text,version integer,path text,sha256 text,content text);
      END IF;
      INSERT INTO clockgrove_birth.pack_births
        (tenant_id,pack_id,pack_version,birth,graph,genesis_event_id)
      VALUES (t,pack,ver,shared->'birth',shared->'graph',shared->>'genesisEventId')
      ON CONFLICT DO NOTHING;
    END IF;
    SELECT content_hash INTO installed FROM clockgrove_birth.pack_artifacts
     WHERE (tenant_id,pack_id,pack_version)=(t,pack,ver);
    IF installed IS DISTINCT FROM digest THEN
      RAISE EXCEPTION 'pack conflict' USING ERRCODE='CG348';
    END IF;
  EXCEPTION
    WHEN SQLSTATE 'CG348' THEN RETURN jsonb_build_object('status','pack-conflict','installed',installed);
    WHEN SQLSTATE 'CG347' THEN RETURN '{"status":"pack"}';
  END;

  INSERT INTO clockgrove.timeline_partitions (tenant_id,world_id,timeline_id,partition_id,space_id)
    SELECT t,w,tl,p->>'partitionId',p->>'spaceId' FROM jsonb_array_elements(seed->'partitions') p;
  INSERT INTO clockgrove.streams (tenant_id,world_id,timeline_id,partition_id,space_id,stream_id)
    SELECT t,w,tl,p->>'partitionId',p->>'spaceId',p->>'streamId' FROM jsonb_array_elements(seed->'partitions') p;
  INSERT INTO clockgrove_birth.provisioning_cases
    (tenant_id,case_id,request_hash,pack_id,pack_version,content_hash,status,seeded_commands,world_id)
  VALUES (t,seed->>'caseId',seed->>'requestHash',pack,ver,digest,'ready',(seed->>'commands')::integer,w);
  INSERT INTO clockgrove_birth.pack_installations
    (tenant_id,installation_id,case_id,world_id,pack_id,pack_version,content_hash,status)
  VALUES (t,seed->>'installationId',seed->>'caseId',w,pack,ver,digest,'installed');
  INSERT INTO clockgrove_birth.world_birth_states
    (tenant_id,world_id,timeline_id,birth_version,pack_id,pack_version,content_hash,state_schema_version,
     state_partition_id,scalars,clock_policy,simulation_epoch,seed_projection_hash,birth_key,deal_streams)
  VALUES (t,w,tl,(seed->>'birthVersion')::integer,pack,ver,digest,(seed->>'stateSchemaVersion')::integer,
          seed#>>'{header,statePartitionId}',seed#>'{header,scalars}',seed->'clock',
          (seed->>'simulationEpoch')::bigint,seed#>>'{header,seedProjectionHash}',seed->>'birthKey',seed->'dealStreams');

  -- The cognition writer checks the journal decision against the current
  -- transaction ID. Keep both outside the admission subtransaction.
  PERFORM clockgrove.execute_journal(command_bytes,journal,NULL);
  PERFORM clockgrove.write_birth_places(auth,w,tl,cmd,decision,seed->'places');

  IF opening IS NOT NULL THEN
    PERFORM set_config('app.principal_id','system:world:' || w,true),
            set_config('app.caller_kind','',true), set_config('app.authentication_method','',true);
    INSERT INTO clockgrove.rule_pass_cursors
      (tenant_id,world_id,timeline_id,partition_id,covered_sequence,carry)
    SELECT t,w,tl,partition_id,head_sequence,opening->'carry'
      FROM clockgrove.timeline_partitions WHERE (tenant_id,world_id,timeline_id)=(t,w,tl);

    PERFORM set_config('app.privacy_ceiling',(auth->'ownerCeiling')::text,true),
            set_config('app.world_step',w,true), set_config('app.world_step_timeline',tl,true);
    INSERT INTO clockgrove.perception_cursors
      (tenant_id,world_id,timeline_id,partition_id,covered_sequence)
    SELECT t,w,tl,partition_id,head_sequence FROM clockgrove.timeline_partitions
     WHERE (tenant_id,world_id,timeline_id,partition_id)=(t,w,tl,seed#>>'{places,0,partition,partitionId}');
    IF NOT FOUND THEN RAISE EXCEPTION 'missing first opening partition'; END IF;

    -- These streams are new and invisible to other transactions. Assign
    -- sequences in opening order, then project each key's highest revision.
    INSERT INTO clockgrove.cognitive_events
      (tenant_id,world_id,timeline_id,actor_id,actor_sequence,event_id,event_type,schema_version,
       simulation_time,privacy_class,payload,payload_hash,principal_id,command_id,authority_decision_id)
    SELECT t,w,tl,d->>'actorId',row_number() OVER (PARTITION BY d->>'actorId' ORDER BY ord),
           d->>'eventId',d->>'type',(d->>'schemaVersion')::integer,(d->>'simulationTime')::bigint,
           d->>'privacyClass',d->'payload',d->>'payloadHash','system:world:' || w,cmd,decision
      FROM jsonb_array_elements(opening->'drafts') WITH ORDINALITY AS drafts(d,ord);
    INSERT INTO clockgrove.actor_relationships
      (tenant_id,world_id,timeline_id,actor_id,relationship_id,to_actor_id,relationship_type,
       revision,revision_event_id,magnitude,payload,principal_id)
    SELECT DISTINCT ON (actor_id,payload->>'relationshipId')
           t,w,tl,actor_id,payload->>'relationshipId',payload->>'toActorId',payload->>'type',
           (payload->>'revision')::integer,event_id,(payload->>'magnitude')::integer,payload,principal_id
      FROM clockgrove.cognitive_events
     WHERE (tenant_id,world_id,timeline_id)=(t,w,tl) AND event_type='RelationshipRevised'
     ORDER BY actor_id,payload->>'relationshipId',(payload->>'revision')::integer DESC;
    INSERT INTO clockgrove.actor_beliefs
      (tenant_id,world_id,timeline_id,actor_id,belief_id,revision,revision_event_id,confidence,status,payload,principal_id)
    SELECT DISTINCT ON (actor_id,payload->>'beliefId')
           t,w,tl,actor_id,payload->>'beliefId',(payload->>'revision')::integer,event_id,
           (payload->>'confidence')::integer,payload->>'status',payload,principal_id
      FROM clockgrove.cognitive_events
     WHERE (tenant_id,world_id,timeline_id)=(t,w,tl) AND event_type='BeliefRevised'
     ORDER BY actor_id,payload->>'beliefId',(payload->>'revision')::integer DESC;
    INSERT INTO clockgrove.cognitive_search
      (tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,source_kind,source_id,
       revision,epistemic,content,byte_length,source_hash,principal_id)
    SELECT tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,source_kind,source_id,
           revision,epistemic,content,byte_length,source_hash,principal_id
      FROM clockgrove.cognitive_search_journal WHERE (tenant_id,world_id,timeline_id)=(t,w,tl);
    PERFORM clockgrove.install_place_caller(auth);
  END IF;
  IF town IS NOT NULL THEN
    IF NOT clockgrove.open_world(t,w,town,seed#>>'{from,entry}') THEN
      RAISE EXCEPTION 'world entry refused' USING ERRCODE='CG349';
    END IF;
  END IF;
  RETURN '{"status":"created"}';
END $$;

ALTER TABLE clockgrove.worlds DROP COLUMN private_deal_cursor;
