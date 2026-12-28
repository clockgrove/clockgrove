ALTER TABLE clockgrove.hint_requests ADD COLUMN progress jsonb;
CREATE INDEX hint_last_given ON clockgrove.hint_requests
  (tenant_id,world_id,timeline_id,principal_id,persona_id,game_id,position)
  WHERE progress IS NOT NULL;
DROP FUNCTION clockgrove.record_hint(text,text,text,text,text,text,text,text,text,text,integer,text,text,text,uuid);

-- The owner history view never includes the player's pending step.
CREATE FUNCTION clockgrove.previous_hint(t text,w text,tl text,p text,s text,m text,v text,game text)
RETURNS TABLE (strength text, progress jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,m,v) IS NOT TRUE THEN
    RAISE EXCEPTION 'hint refused' USING ERRCODE='42501';
  END IF;
  RETURN QUERY SELECT r.level,r.progress FROM clockgrove.hint_requests r
    WHERE (r.tenant_id,r.world_id,r.timeline_id,r.principal_id,r.persona_id,r.game_id)=
      (t,w,tl,clockgrove.runtime_principal_id(),v,game) AND r.progress IS NOT NULL
    ORDER BY r.position DESC LIMIT 1;
END $$;

CREATE FUNCTION clockgrove.record_hint(t text,w text,tl text,p text,s text,m text,v text,
  game text, strength text, reply text, price integer, result text, decision text,
  key_hash text, ticket uuid, step jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  who text := clockgrove.runtime_principal_id();
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,m,v) IS NOT TRUE THEN
    RAISE EXCEPTION 'hint refused' USING ERRCODE='42501';
  END IF;
  IF ticket IS NOT NULL THEN
    -- A failed call belongs in history but leaves no verdict to reuse.
    IF decision='failed' THEN
      DELETE FROM clockgrove.hint_rulings
        WHERE (tenant_id,town_id,principal_id,persona_id,screen,claim)=
          (t,clockgrove.governing_world(t,w),who,v,key_hash,ticket) AND ruling IS NULL;
    ELSE
      UPDATE clockgrove.hint_rulings SET ruling=decision
        WHERE (tenant_id,town_id,principal_id,persona_id,screen,claim)=
          (t,clockgrove.governing_world(t,w),who,v,key_hash,ticket) AND ruling IS NULL;
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'missing hint claim'; END IF;
  END IF;
  INSERT INTO clockgrove.hint_requests
    (tenant_id,world_id,timeline_id,principal_id,persona_id,game_id,level,words,cost,outcome,ruling,progress)
    VALUES (t,w,tl,who,v,game,strength,reply,price,result,decision,step);
END $$;

REVOKE ALL ON FUNCTION clockgrove.record_hint(text,text,text,text,text,text,text,text,text,text,integer,text,text,text,uuid,jsonb),
  clockgrove.previous_hint(text,text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.record_hint(text,text,text,text,text,text,text,text,text,text,integer,text,text,text,uuid,jsonb),
  clockgrove.previous_hint(text,text,text,text,text,text,text,text) TO clockgrove_runtime;
