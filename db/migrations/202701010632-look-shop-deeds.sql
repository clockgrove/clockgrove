-- Live looks only. Keep the world step local to the installed sellers' evidence,
-- as in asWorldOwner, so no other projection sees private cognition.
CREATE FUNCTION clockgrove.look_shop_deeds(t text,w text,tl text,p text,s text,m text,v text,per_resident integer)
RETURNS jsonb LANGUAGE plpgsql STABLE
SET search_path TO pg_catalog
AS $$
DECLARE
  ceiling jsonb := current_setting('app.privacy_ceiling')::jsonb;
  previous_world text := current_setting('app.world_step',true);
  previous_timeline text := current_setting('app.world_step_timeline',true);
  sellers text[];
  evidence jsonb;
BEGIN
  SELECT array_agg(DISTINCT offer->>'actorId') INTO sellers
    FROM clockgrove_birth.pack_installations installation
    JOIN clockgrove_birth.pack_artifact_resources resource USING (tenant_id,pack_id,pack_version)
    CROSS JOIN LATERAL (SELECT convert_from(resource.content,'UTF8')::jsonb AS policy OFFSET 0) decoded
    CROSS JOIN LATERAL jsonb_array_elements(
      (policy#>'{policy,shops,listings}') || coalesce(policy#>'{policy,shops,playerOffers}','[]')
    ) offer
    WHERE installation.tenant_id=t AND installation.world_id=w AND resource.resource_kind='policies'
      AND policy->>'type'='clockgrove.world-behavior-policy'
      AND jsonb_array_length(policy#>'{policy,shops,trustTerms}')>0;
  IF sellers IS NULL OR clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,m,v) IS NOT TRUE
    THEN RETURN '[]'; END IF;

  IF NOT (ceiling->'allowedCategories' ? 'private_cognition') THEN
    PERFORM set_config('app.privacy_ceiling',
      jsonb_set(ceiling,'{allowedCategories}',(ceiling->'allowedCategories') || '["private_cognition"]')::text,true);
  END IF;
  PERFORM set_config('app.world_step',w,true), set_config('app.world_step_timeline',tl,true);

  -- Match readDeedEvidence's persona filter before the per-resident bound.
  SELECT coalesce(jsonb_agg(held),'[]') INTO evidence FROM (
    SELECT 'belief' AS kind,recent.payload FROM unnest(sellers) AS seller(id)
    CROSS JOIN LATERAL (
      SELECT belief.payload FROM clockgrove.actor_beliefs belief
      WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND actor_id=seller.id
        AND status IN ('active','weakened','consolidated') AND confidence>0
        AND coalesce(payload->>'evidenceStatus','')<>'contradicted'
        AND payload ? 'deed' AND payload->'deed'->'doer'->>'personId'=v
        AND ((SELECT clockgrove.media_epoch(t,w))=0 OR NOT clockgrove.about_erased_media(t,w,revision_event_id))
      ORDER BY (payload->'deed'->>'at')::bigint DESC,
               (payload->'deed'->>'atRevision')::numeric DESC NULLS LAST,belief_id
      LIMIT per_resident
    ) recent
    UNION ALL
    SELECT 'edge',payload FROM clockgrove.actor_relationships
    WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND actor_id=ANY(sellers) AND to_actor_id=v
      AND ((SELECT clockgrove.media_epoch(t,w))=0 OR NOT clockgrove.about_erased_media(t,w,revision_event_id))
  ) held;

  PERFORM set_config('app.privacy_ceiling',ceiling::text,true),
          set_config('app.world_step',coalesce(previous_world,''),true),
          set_config('app.world_step_timeline',coalesce(previous_timeline,''),true);
  RETURN evidence;
END
$$;

REVOKE ALL ON FUNCTION clockgrove.look_shop_deeds(text,text,text,text,text,text,text,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.look_shop_deeds(text,text,text,text,text,text,text,integer) TO clockgrove_runtime;
