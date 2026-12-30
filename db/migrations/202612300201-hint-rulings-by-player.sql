-- A hint's ruling belonged to a player's public id, which is new in every world, so a restart asked and
-- paid the referee again for the same words. Their principal alone names them across a town's worlds.
DELETE FROM clockgrove.hint_rulings r USING clockgrove.hint_rulings k
  WHERE (r.tenant_id,r.town_id,r.principal_id,r.screen)=(k.tenant_id,k.town_id,k.principal_id,k.screen)
    AND (r.ruling IS NULL,r.persona_id)>(k.ruling IS NULL,k.persona_id);
ALTER TABLE clockgrove.hint_rulings DROP CONSTRAINT hint_rulings_pkey;
ALTER TABLE clockgrove.hint_rulings DROP COLUMN persona_id;
ALTER TABLE clockgrove.hint_rulings ADD PRIMARY KEY (tenant_id,town_id,principal_id,screen);

CREATE OR REPLACE FUNCTION clockgrove.claim_hint(t text,w text,tl text,p text,s text,m text,v text,
  key_hash text, ticket uuid, charge bigint)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  town text := clockgrove.governing_world(t,w);
  who text := clockgrove.runtime_principal_id();
  answer text;
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,m,v) IS NOT TRUE THEN
    RAISE EXCEPTION 'hint refused' USING ERRCODE='42501';
  END IF;
  IF charge IS NOT NULL AND NOT EXISTS (SELECT FROM clockgrove.referee_budgets
    WHERE tenant_id=t AND world_id=town AND enabled) THEN RETURN 'referee-off'; END IF;
  INSERT INTO clockgrove.hint_rulings VALUES (t,town,who,key_hash,ticket,NULL)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    SELECT ruling INTO answer FROM clockgrove.hint_rulings
      WHERE (tenant_id,town_id,principal_id,screen)=(t,town,who,key_hash);
    RETURN coalesce(answer,'pending');
  END IF;
  IF charge IS NOT NULL THEN
    answer := clockgrove.reserve_referee_model_call_result(t,w,tl,p,s,m,v,charge);
    IF answer <> 'admitted' THEN
      DELETE FROM clockgrove.hint_rulings
        WHERE (tenant_id,town_id,principal_id,screen)=(t,town,who,key_hash);
      RETURN answer;
    END IF;
  END IF;
  RETURN 'claimed';
END $$;

CREATE OR REPLACE FUNCTION clockgrove.record_hint(t text,w text,tl text,p text,s text,m text,v text,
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
    IF decision IN ('failed','invalid','referee-budget') THEN
      DELETE FROM clockgrove.hint_rulings
        WHERE (tenant_id,town_id,principal_id,screen,claim)=
          (t,clockgrove.governing_world(t,w),who,key_hash,ticket) AND ruling IS NULL;
    ELSE
      UPDATE clockgrove.hint_rulings SET ruling=decision
        WHERE (tenant_id,town_id,principal_id,screen,claim)=
          (t,clockgrove.governing_world(t,w),who,key_hash,ticket) AND ruling IS NULL;
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'missing hint claim'; END IF;
  END IF;
  INSERT INTO clockgrove.hint_requests
    (tenant_id,world_id,timeline_id,principal_id,persona_id,game_id,level,words,cost,outcome,ruling,progress)
    VALUES (t,w,tl,who,v,game,strength,reply,price,result,decision,step);
END $$;
