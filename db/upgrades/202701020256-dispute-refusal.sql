-- A signed dispute names the caller and category only. Replaying the ticket
-- cannot open another review. No journal event or message is needed.
CREATE FUNCTION clockgrove.dispute_refusal(t text,w text,kind text,ticket uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  caller text := clockgrove.runtime_principal_id();
  next_id bigint;
BEGIN
  IF current_setting('app.caller_kind',true) IS DISTINCT FROM 'person'
    OR clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR kind IS NULL OR kind NOT IN ('harm_to_others','harassment','hate','sexual_message',
      'self_harm_encouragement','sexual_minors','grooming','swearing','abuse')
    OR ticket IS NULL OR NOT EXISTS (SELECT FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.principal_id)=(t,w,caller) AND clockgrove.membership_in_force(m)
        AND NOT ('actor'=ANY(m.roles)) AND m.privacy_ceiling->'allowedCategories' ? 'public_scene')
  THEN RAISE EXCEPTION 'visitor dispute refused' USING ERRCODE='42501'; END IF;

  INSERT INTO clockgrove.visitor_moderation_settings(tenant_id,world_id,last_id) VALUES(t,w,1)
    ON CONFLICT (tenant_id,world_id) DO UPDATE SET last_id=clockgrove.visitor_moderation_settings.last_id+1
    RETURNING last_id INTO next_id;
  INSERT INTO clockgrove.visitor_reviews
    (tenant_id,world_id,review_id,speaker,targets,flagged,reporter,note,evidence,request_id)
    VALUES(t,w,next_id,caller,'{}',false,caller,'Disputed refusal',
      jsonb_build_object('correction',kind),'dispute:' || ticket::text)
    ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION clockgrove.dispute_refusal(text,text,text,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.dispute_refusal(text,text,text,uuid) TO clockgrove_runtime;
