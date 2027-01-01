-- Hand off WorldReady to each place at the head just recorded by the journal.
CREATE FUNCTION clockgrove.write_birth_places(auth jsonb,w text,tl text,cmd text,decision text,places jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  t text := auth->>'tenantId';
  principal text := auth->>'principalId';
  place jsonb;
  part text;
  space text;
  live jsonb;
  mind jsonb;
BEGIN
  FOR place IN SELECT value FROM jsonb_array_elements(places) LOOP
    part := place#>>'{partition,partitionId}';
    space := place#>>'{partition,spaceId}';
    live := place->'state';
    mind := place->'cognition';
    INSERT INTO clockgrove.partition_states
      (tenant_id,world_id,timeline_id,partition_id,space_id,revision,covered_head_sequence,
       simulation_time,document_version,document,document_hash,state_hash)
    SELECT t,w,tl,part,space,(live->>'revision')::bigint,head_sequence,(live->>'simulationTime')::bigint,
           (live->>'documentVersion')::integer,live->'document',live->>'documentHash',live->>'stateHash'
      FROM clockgrove.timeline_partitions
     WHERE (tenant_id,world_id,timeline_id,partition_id,space_id)=(t,w,tl,part,space);
    IF NOT FOUND THEN RAISE EXCEPTION 'missing birth partition %',part; END IF;
    INSERT INTO clockgrove.partition_state_rows (tenant_id,timeline_id,partition_id,collection,row_key,value)
      SELECT t,tl,part,r->>'table',r->>'key',r->'value' FROM jsonb_array_elements(live->'rows') r;
    IF mind IS NOT NULL THEN
      PERFORM set_config('app.privacy_ceiling',(auth->'ownerCeiling')::text,true),
              set_config('app.world_step',w,true), set_config('app.world_step_timeline',tl,true);
      INSERT INTO clockgrove.partition_cognition
        (tenant_id,timeline_id,partition_id,privacy_class,document_version,document,cognition_hash,
         principal_id,command_id,authority_decision_id)
      VALUES (t,tl,part,'private_cognition',(mind->>'documentVersion')::integer,mind->'document',
              mind->>'cognitionHash',principal,cmd,decision);
      PERFORM set_config('app.privacy_ceiling',(auth->'privacyCeiling')::text,true),
              set_config('app.world_step','',true), set_config('app.world_step_timeline','',true);
    END IF;
    INSERT INTO clockgrove.partition_schedules
      (tenant_id,world_id,timeline_id,partition_id,space_id,schedule_id,idempotency_key,owner_partition_id,
       due_at,priority,tie_break_key,kind,payload_version,catch_up_class,supersedes,item,item_hash,status,scheduled_by_command_id)
    SELECT t,w,tl,part,space,s->>'scheduleId',s->>'idempotencyKey',s->>'ownerPartitionId',
           (s->>'dueAt')::bigint,(s->>'priority')::bigint,s->>'tieBreakKey',s->>'kind',
           (s->>'payloadVersion')::integer,s->>'catchUpClass',s->>'supersedes',s->'item',s->>'itemHash','pending',cmd
      FROM jsonb_array_elements(live->'schedules') s;
  END LOOP;

END $$;
REVOKE ALL ON FUNCTION clockgrove.write_birth_places(jsonb,text,text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.write_birth_places(jsonb,text,text,text,text,jsonb) TO clockgrove_runtime;

-- Run with the caller's grants and row policies. Each step sees the preceding
-- writes (in particular WorldReady's new heads), even on a single wire query.
CREATE FUNCTION clockgrove.start_private_world(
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
  cursor_value text;
  previous jsonb;
BEGIN
  PERFORM set_config('app.tenant_id',t,true);
  PERFORM clockgrove.install_place_caller(auth);
  IF auth ? 'correlationId' THEN PERFORM set_config('application_name',auth->>'correlationId',true); END IF;

  -- A cursor callback needs the admission decision before it can build the
  -- journal. Hold admission across the callback, including on a cold pack.
  IF seed ? 'takeDeal' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('kept-worlds/' || t || '/' || person, 2164));
  END IF;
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
    IF seed ? 'takeDeal' THEN RAISE EXCEPTION 'take deal' USING ERRCODE='CG346'; END IF;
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
    WHEN SQLSTATE 'CG346' THEN
      SELECT private_deal_cursor INTO cursor_value FROM clockgrove.worlds
       WHERE (tenant_id,world_id)=(t,town) FOR NO KEY UPDATE;
      IF NOT FOUND THEN RETURN '{"status":"unknown"}'; END IF;
      RETURN jsonb_build_object('status','deal','cursor',cursor_value,'needsPack',NOT EXISTS (
        SELECT FROM clockgrove_birth.pack_births b
         WHERE (b.tenant_id,b.pack_id,b.pack_version)=(t,pack,ver)));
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
    IF seed ? 'nextDeal' THEN
      UPDATE clockgrove.worlds SET private_deal_cursor=seed->>'nextDeal'
       WHERE (tenant_id,world_id)=(t,town);
    END IF;
  END IF;
  RETURN '{"status":"created"}';
END $$;
REVOKE ALL ON FUNCTION clockgrove.start_private_world(jsonb,jsonb,bytea,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.start_private_world(jsonb,jsonb,bytea,jsonb,jsonb) TO clockgrove_runtime;

-- A volatile read can see the installation and memberships written earlier in this statement.
CREATE FUNCTION clockgrove.private_entry(auth jsonb, asked text, words text, starter jsonb)
RETURNS TABLE("worldId" text, "timelineId" text, "spaceId" text, "as" text, entry text,
              issued text, installation jsonb, home text, town_clock jsonb)
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path TO pg_catalog AS $$
DECLARE
  t text := auth->>'tenantId';
BEGIN
  IF asked IS NULL AND words IS NULL THEN RETURN; END IF;
  PERFORM set_config('app.tenant_id',t,true);
  PERFORM clockgrove.install_place_caller(auth);
  IF auth ? 'correlationId' THEN PERFORM set_config('application_name',auth->>'correlationId',true); END IF;
  SELECT * INTO "worldId","timelineId","spaceId","as",entry FROM clockgrove.enter_world(t,asked,words);
  IF (starter->>'created')::boolean AND ("worldId" IS NULL OR "as"='oversee') THEN
    RAISE EXCEPTION 'keeper entry refused' USING ERRCODE='CG349';
  END IF;
  IF NOT FOUND THEN RETURN; END IF;
  IF "worldId" IS NOT NULL AND "as" <> 'oversee' THEN
    IF starter IS NOT NULL THEN
      IF entry <> 'one' THEN
        issued := clockgrove.invite_to_world(t,"worldId",'play',starter->>'digest',false,NULL,true,
                                              (starter->>'capacity')::integer);
      END IF;
      SELECT jsonb_build_object('clock_policy',p.clock_policy,'simulation_time',p.simulation_time::text,
                                 'genesis_clock_policy',b.clock_policy,'fork_clock_policy',p.fork_clock_policy)
        INTO town_clock FROM clockgrove.partition_states p
        JOIN clockgrove_birth.world_birth_states b USING (tenant_id,world_id,timeline_id)
       WHERE (p.tenant_id,p.world_id,p.timeline_id,p.space_id)=
             (t,starter->>'worldId',starter->>'timelineId',starter->>'spaceId');
    END IF;
    SELECT jsonb_build_object('pack_id',pack_id,'pack_version',pack_version,
                              'content_hash',content_hash,'shop_quote_salt',shop_quote_salt)
      INTO installation FROM clockgrove_birth.pack_installations
     WHERE tenant_id=t AND world_id="worldId";
    home := coalesce(clockgrove.home_of_space(t,"worldId","spaceId"),"spaceId");
  END IF;
  RETURN QUERY SELECT "worldId","timelineId","spaceId","as",entry,issued,installation,home,town_clock;
END $$;
REVOKE ALL ON FUNCTION clockgrove.private_entry(jsonb,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.private_entry(jsonb,text,text,jsonb) TO clockgrove_runtime;

-- Use the same ready clock principal and public ceiling as the autonomous town reader.
CREATE FUNCTION clockgrove.town_genesis(t text, w text, tl text, s text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO pg_catalog
AS $$
DECLARE
  principal text := clockgrove.resolve_ready_clock_principal(t,w,tl,s);
  caller text := current_setting('app.principal_id',true);
  ceiling text := current_setting('app.privacy_ceiling',true);
  result jsonb;
BEGIN
  IF principal IS NULL THEN RETURN NULL; END IF;
  PERFORM set_config('app.principal_id',principal,true),
          set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene"]}',true);
  result := (SELECT jsonb_agg(jsonb_build_object('event_type',event_type,
      'correlation_id',correlation_id,'payload',payload) ORDER BY journal_position)
    FROM clockgrove.events WHERE (tenant_id,world_id,timeline_id)=(t,w,tl)
      AND event_type IN ('WorldGenesisCreated','WorldSeedCommandApplied'));
  PERFORM set_config('app.principal_id',caller,true), set_config('app.privacy_ceiling',ceiling,true);
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION clockgrove.town_genesis(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.town_genesis(text,text,text,text) TO clockgrove_runtime;
