-- Observe the generation before locking. A concurrent winner or a lost reply followed by
-- another claim must fence this incarnation. A retry may only recover its own claim.
CREATE FUNCTION clockgrove.claim_alarm(t text, w text, tl text, s text, incarnation text,
  route text, held text, retry boolean, load boolean)
RETURNS TABLE(principal text, claimed_generation text, seat text, accepted boolean, empty_line boolean)
LANGUAGE plpgsql AS $$
DECLARE
  observed bigint;
  locked bigint;
  holder text;
BEGIN
  principal := clockgrove.resolve_ready_clock_principal(t,w,tl,s);
  IF principal IS NULL THEN RETURN; END IF;
  PERFORM set_config('app.tenant_id', t, true), set_config('app.principal_id', principal, true),
    set_config('app.privacy_ceiling', CASE WHEN load
      THEN '{"version":1,"allowedCategories":["public_scene","private_cognition"]}'
      ELSE '{"version":1,"allowedCategories":["public_scene"]}' END, true),
    set_config('app.world_step',CASE WHEN load THEN w ELSE '' END,true),
    set_config('app.world_step_timeline',CASE WHEN load THEN tl ELSE '' END,true),
    set_config('app.caller_kind','',true), set_config('app.authentication_method','',true);
  SELECT p.clock_owner_generation INTO observed FROM clockgrove.partition_states p
    WHERE (p.tenant_id,p.world_id,p.timeline_id,p.space_id)=(t,w,tl,s);
  SELECT p.clock_owner_generation,p.clock_owner_id INTO locked,holder FROM clockgrove.partition_states p
    WHERE (p.tenant_id,p.world_id,p.timeline_id,p.space_id)=(t,w,tl,s) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF route IS NOT NULL THEN
    SELECT p.seat::text INTO seat FROM clockgrove.owner_placements p
      WHERE p.tenant_id=t AND p.route_name=route;
  END IF;
  accepted := false;
  IF seat IS NOT DISTINCT FROM held THEN
    IF holder = incarnation THEN
      accepted := true;
    ELSIF NOT retry AND locked = observed THEN
      locked := locked + 1;
      UPDATE clockgrove.partition_states p SET clock_owner_generation=locked,clock_owner_id=incarnation
        WHERE (p.tenant_id,p.world_id,p.timeline_id,p.space_id)=(t,w,tl,s);
      accepted := FOUND;
    END IF;
  END IF;
  claimed_generation := locked::text;
  empty_line := NOT EXISTS (SELECT FROM clockgrove.waiting_acts a
    WHERE (a.tenant_id,a.world_id,a.timeline_id,a.space_id)=(t,w,tl,s)
      AND (a.settled_at IS NULL OR a.refusal IS NOT NULL));
  RETURN QUERY SELECT principal,claimed_generation,seat,accepted,empty_line;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.claim_alarm(text,text,text,text,text,text,text,boolean,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.claim_alarm(text,text,text,text,text,text,text,boolean,boolean) TO clockgrove_runtime;
