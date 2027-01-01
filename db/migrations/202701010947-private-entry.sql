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
