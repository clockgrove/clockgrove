CREATE OR REPLACE FUNCTION clockgrove.visitor_denial_known(p_denial text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT p_denial = ANY (ARRAY['entry-denied','not-joined','policy-denied','not-yours','unavailable',
    'referee-off','referee-budget','referee-unavailable','anchored','space-only',
    'invalid-input','invalid-crossing','wrong-placement','not-held','inaccessible','full','gift-refused','absent','group','unknown-target',
    'unknown-use','same-object','tool-unreachable','target-unreachable','tool-unsupported','target-unsupported',
    'missing-physics','unusable','already-opened','too-dark','not-light','state-condition',
    'not-media','unplayable','no-player',
    'too-much','does-not-fit','too-laden','too-wide','no-footing','too-heavy-for-way','out-of-reach','unsteady',
    'know-how','tired','not-known','already-known','nothing-to-learn','same-person','not-present','not-asked',
    'already-asked','enough-asked','one-is-enough','already-lifting','not-ready','not-together'])
$$;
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
