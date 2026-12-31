CREATE OR REPLACE FUNCTION clockgrove.hint_history(t text,w text,tl text,s text,m text,v text,prior bigint)
RETURNS TABLE ("position" text, "personaId" text, "gameId" text, level text, "text" text,
  cost integer, outcome text, ruling text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  who text := clockgrove.runtime_principal_id();
  owns boolean;
  see_all boolean;
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE OR NOT EXISTS (
    SELECT FROM clockgrove.timeline_partitions h WHERE (h.tenant_id,h.world_id,h.timeline_id,h.space_id)=(t,w,tl,s)
      AND clockgrove.visitor_authorized(t,w,tl,h.partition_id,s,m,v,NULL,NULL,'runtime:world-observe')
  ) THEN RAISE EXCEPTION 'hint history refused' USING ERRCODE='42501'; END IF;
  owns := EXISTS (
    SELECT FROM clockgrove.world_memberships a
      WHERE (a.tenant_id,a.world_id,a.timeline_id,a.membership_id,a.principal_id,a.persona_id)=(t,w,tl,m,who,v)
        AND 'owner'=ANY(a.roles) AND clockgrove.membership_in_force(a));
  see_all := owns OR w=ANY(clockgrove.my_kept_worlds(t));
  -- A ruling tells why a hint was held back, which would itself be a hint to whoever plays here.
  RETURN QUERY SELECT r.position::text,r.persona_id,r.game_id,r.level,r.words,r.cost,r.outcome,
      CASE WHEN owns THEN r.ruling END
    FROM clockgrove.hint_requests r
    WHERE (r.tenant_id,r.world_id,r.timeline_id)=(t,w,tl)
      AND (see_all OR (r.principal_id,r.persona_id)=(who,v))
      AND (prior IS NULL OR r.position < prior)
    ORDER BY r.position DESC LIMIT 51; -- 50 replies plus one to detect an earlier page
END $$;
