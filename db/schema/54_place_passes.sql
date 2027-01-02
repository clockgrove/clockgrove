-- Subscription policies themselves are private. The owner needs only a wake-up bit.
CREATE FUNCTION clockgrove.place_has_hints(t text, w text, tl text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT clockgrove.has_runtime_context(t) AND clockgrove.runtime_principal_id()='system:world:' || w
    AND EXISTS (SELECT FROM clockgrove.actor_activation_policies p
      WHERE p.tenant_id=t AND p.world_id=w AND p.timeline_id=tl AND EXISTS (
        SELECT FROM jsonb_array_elements(p.configurations) c
        WHERE c->>'enabled'='true' AND c->>'kind' IN ('subscription','threshold')))
$$;

-- Match the fold's installed owners and decaying types. A pinned parent
-- revision can have moved to the fork archive after an undo.
CREATE FUNCTION clockgrove.first_decay(t text,w text,tl text,policy jsonb)
RETURNS bigint LANGUAGE sql STABLE STRICT AS $$
  SELECT min((edge.payload->>'simulationTime')::bigint)
    FROM clockgrove.due_relationships(t,w,tl,(policy->>'cutoff')::bigint) due(id)
    CROSS JOIN LATERAL (
      SELECT payload FROM clockgrove.cognitive_events
       WHERE tenant_id=t AND event_id=due.id
      UNION ALL
      SELECT payload FROM clockgrove.fork_archived_cognition(t,w,tl)
       WHERE event_id=due.id
    ) edge
   WHERE policy->'actors' ? (edge.payload->>'fromActorId')
     AND policy->'types' ? (edge.payload->>'type')
     AND (edge.payload->>'simulationTime')::bigint > coalesce((policy->>'after')::bigint,-1)
$$;
REVOKE ALL ON FUNCTION clockgrove.first_decay(text,text,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.first_decay(text,text,text,jsonb) TO clockgrove_runtime;

-- Evaluate after the batch, while its partition and undo line are still locked.
CREATE FUNCTION clockgrove.place_pass_facts(place jsonb, written jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  t text := place->>'tenantId';
  w text := place->>'worldId';
  tl text := place->>'timelineId';
  part text := place->>'partitionId';
  actor text := clockgrove.resolve_ready_clock_principal(t,w,tl,place->>'spaceId');
  firing text;
  cutoff bigint;
  changes boolean;
  authored jsonb;
  perceived bigint;
BEGIN
  IF clockgrove.has_runtime_context(t) IS NOT TRUE OR actor IS NULL THEN
    IF place ? 'quietThrough' THEN
      RAISE EXCEPTION 'no ready played owner' USING ERRCODE='CG040';
    END IF;
    IF jsonb_array_length(place->'firings') > 0 THEN
      RAISE EXCEPTION 'no ready rule owner' USING ERRCODE='CG041';
    END IF;
    RETURN written;
  END IF;
  PERFORM set_config('app.principal_id',actor,true),
          set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene"]}',true);
  FOR firing IN SELECT jsonb_array_elements_text(place->'firings') LOOP
    IF clockgrove.firing_in_play(t,tl,firing) IS NOT TRUE THEN
      RAISE EXCEPTION 'rule taken back' USING ERRCODE='CG041';
    END IF;
  END LOOP;
  SELECT journal_position INTO cutoff FROM clockgrove.events
    WHERE tenant_id=t AND timeline_id=tl AND partition_id=part
      AND partition_sequence=(place->>'headSequence')::bigint + 1;
  -- A batch spanning a change of rule sources needs the individual journal cuts.
  changes := EXISTS (SELECT FROM clockgrove.events WHERE tenant_id=t AND world_id=w
    AND timeline_id=tl AND event_type IN ('rule.authored','RuleControlChanged')
    AND journal_position >= cutoff);
  SELECT jsonb_agg(event ORDER BY id) INTO authored FROM (
    SELECT DISTINCT ON (payload->>'ruleId') payload->>'ruleId' AS id, payload->'kernelEvent' AS event
    FROM clockgrove.events WHERE tenant_id=t AND world_id=w AND timeline_id=tl
      AND event_type='rule.authored' ORDER BY payload->>'ruleId',journal_position DESC) r;
  -- Another place may have authored the timeline's first rule since this owner loaded.
  -- Roll back the whole optimistic batch so the visitor's pass runs before its advance.
  IF place->>'idleAdvance' = 'true' AND authored IS NOT NULL THEN
    RAISE EXCEPTION 'authored rules changed before idle advance' USING ERRCODE='CG040';
  END IF;
  -- A played stretch checked every transition up to this sequence. Preserve cooldowns;
  -- causal depth at an earlier instant expires when time moves on. Never skip a held group.
  IF place ? 'quietThrough' THEN
    IF changes OR place->'authored' IS DISTINCT FROM coalesce(authored,'null'::jsonb)
       OR EXISTS (SELECT FROM clockgrove.rule_firings WHERE tenant_id=t AND timeline_id=tl
          AND partition_id=part AND disposition='pending') THEN
      RAISE EXCEPTION 'rule cut changed before played advance' USING ERRCODE='CG040';
    END IF;
    UPDATE clockgrove.rule_pass_cursors SET covered_sequence=(place->>'quietThrough')::bigint,
      carry=carry-'depth', updated_at=statement_timestamp()
      WHERE tenant_id=t AND timeline_id=tl AND partition_id=part
        AND covered_sequence=(place->>'headSequence')::bigint AND NOT carry ? 'held';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'rule cursor changed before played advance' USING ERRCODE='CG040';
    END IF;
  END IF;
  -- Only an exact cursor match can cover the silent prefix. Never wait on
  -- an in-flight perception writer or let a failed hint refuse a physical act.
  IF place ? 'perceivedThrough' THEN
    BEGIN
      PERFORM set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene","private_cognition"]}',true),
              set_config('app.world_step',w,true), set_config('app.world_step_timeline',tl,true);
      UPDATE clockgrove.perception_cursors c
         SET covered_sequence=(place->>'perceivedThrough')::bigint, updated_at=statement_timestamp()
       WHERE c.tenant_id=t AND c.world_id=w AND c.timeline_id=tl AND c.partition_id=part
         AND c.covered_sequence=(place->>'headSequence')::bigint
         AND EXISTS (SELECT FROM clockgrove.perception_cursors at
          WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND partition_id=part
            AND covered_sequence=(place->>'headSequence')::bigint
          FOR UPDATE SKIP LOCKED)
         AND NOT EXISTS (SELECT FROM clockgrove.field_guide_readings(t,w,tl,part,(place->>'perceivedThrough')::bigint))
         AND clockgrove.first_decay(t,w,tl,place->'decay') IS NULL
       RETURNING covered_sequence INTO perceived;
      PERFORM set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene"]}',true),
              set_config('app.world_step','',true), set_config('app.world_step_timeline','',true);
    EXCEPTION WHEN OTHERS THEN
      perceived := NULL;
    END;
  END IF;
  IF place->>'hasRules' = 'false' AND NOT changes AND authored IS NULL
    AND NOT EXISTS (SELECT FROM clockgrove.rule_firings WHERE tenant_id=t AND timeline_id=tl
      AND partition_id=part AND disposition='pending') THEN
    -- Keep recovery and play-paced clock barriers current even without a pass.
    INSERT INTO clockgrove.rule_pass_cursors(tenant_id,world_id,timeline_id,partition_id,covered_sequence,carry)
      SELECT t,w,tl,part,head_sequence,'{}'::jsonb FROM clockgrove.timeline_partitions
        WHERE tenant_id=t AND timeline_id=tl AND partition_id=part AND head_sequence>0
      ON CONFLICT (tenant_id,timeline_id,partition_id) DO UPDATE SET
        covered_sequence=excluded.covered_sequence, updated_at=statement_timestamp()
        WHERE clockgrove.rule_pass_cursors.covered_sequence < excluded.covered_sequence;
    RETURN written || jsonb_build_object('passes',jsonb_build_object(
      'perceivedThrough',perceived::text,'principal',actor,'hints',clockgrove.place_has_hints(t,w,tl),'skip',true));
  END IF;
  RETURN written || jsonb_build_object('passes', jsonb_build_object(
    'changes',changes,'skippedThrough',place->>'quietThrough',
    'perceivedThrough',perceived::text,'principal',actor,'hints',clockgrove.place_has_hints(t,w,tl),
    'line',(SELECT line::text FROM clockgrove.undo_lines WHERE tenant_id=t AND timeline_id=tl),
    'cursor',(SELECT jsonb_build_object('covered',covered_sequence::text,'carry',carry)
      FROM clockgrove.rule_pass_cursors WHERE tenant_id=t AND timeline_id=tl AND partition_id=part),
    'pending',EXISTS (SELECT FROM clockgrove.rule_firings WHERE tenant_id=t AND timeline_id=tl
      AND partition_id=part AND disposition='pending' AND NOT (place->'firings' ? firing_id)),
    'depths',(SELECT jsonb_object_agg(firing_id,depth) FROM clockgrove.rule_firings
      WHERE tenant_id=t AND firing_id IN (SELECT jsonb_array_elements_text(place->'firings'))),
    'authored',authored,
    'controls',(SELECT jsonb_agg(setting) FROM (
      SELECT DISTINCT ON (payload->>'ruleId') payload AS setting
      FROM clockgrove.events WHERE tenant_id=t AND world_id=w AND timeline_id=tl
        AND event_type='RuleControlChanged' ORDER BY payload->>'ruleId',journal_position DESC) c)
  ));
END $$;

CREATE FUNCTION clockgrove.record_place_rules(t text,w text,tl text,part text,expected text,
  covered bigint,prior jsonb,through_seq bigint,next_carry jsonb,drafts jsonb) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  held bigint := clockgrove.hold_line(t,tl);
BEGIN
  IF held IS NULL OR expected <> (CASE WHEN held=0 THEN tl ELSE tl || '/line/' || held END)
     OR clockgrove.admit_preview_activity(t,w,tl) IS NOT TRUE THEN RETURN false; END IF;
  INSERT INTO clockgrove.rule_pass_cursors(tenant_id,world_id,timeline_id,partition_id,covered_sequence,carry)
    VALUES(t,w,tl,part,covered,prior) ON CONFLICT DO NOTHING;
  PERFORM FROM clockgrove.rule_pass_cursors WHERE tenant_id=t AND timeline_id=tl AND partition_id=part
    AND covered_sequence=covered AND carry=prior FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO clockgrove.rule_firings(tenant_id,world_id,timeline_id,partition_id,firing_id,rule_id,
    rule_version,trigger_command_id,simulation_time,depth,trigger,evidence,intent,command_id,
    disposition,reason,principal_id,settled_at)
    SELECT t,w,tl,part,f."firingId",f."ruleId",f."ruleVersion",f."triggerCommandId",f."simulationTime",
      f.depth,f.trigger,f.evidence,f.intent,f."commandId",f.disposition,f.reason,
      clockgrove.runtime_principal_id(),CASE WHEN f.disposition <> 'pending' THEN statement_timestamp() END
    FROM jsonb_to_recordset(drafts) f("firingId" text,"ruleId" text,"ruleVersion" integer,
      "triggerCommandId" text,"simulationTime" bigint,depth integer,trigger jsonb,evidence jsonb,
      intent jsonb,"commandId" text,disposition text,reason text)
    ON CONFLICT (tenant_id,firing_id) DO NOTHING;
  UPDATE clockgrove.rule_pass_cursors SET covered_sequence=through_seq,carry=next_carry,updated_at=statement_timestamp()
    WHERE tenant_id=t AND timeline_id=tl AND partition_id=part;
  RETURN true;
END $$;

CREATE FUNCTION clockgrove.settle_place_rule(t text,id text,outcome text,why text) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE clockgrove.rule_firings SET disposition=outcome,reason=why,settled_at=statement_timestamp()
    WHERE tenant_id=t AND firing_id=id AND disposition='pending'
      AND clockgrove.admit_preview_activity(tenant_id,world_id,timeline_id);
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION clockgrove.place_has_hints(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.place_has_hints(text,text,text) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.place_pass_facts(jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.place_pass_facts(jsonb,jsonb) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.record_place_rules(text,text,text,text,text,bigint,jsonb,bigint,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.record_place_rules(text,text,text,text,text,bigint,jsonb,bigint,jsonb,jsonb) TO clockgrove_runtime;
REVOKE ALL ON FUNCTION clockgrove.settle_place_rule(text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.settle_place_rule(text,text,text,text) TO clockgrove_runtime;
