-- As in visitorEvidenceEvents, the server folds private changes into physical state.
-- Never select other operator evidence or widen the enclosing statement's ceiling.
CREATE FUNCTION clockgrove.look_replay(t text,w text,tl text,p text,s text,m text,v text,from_sequence bigint,through_sequence bigint,required_grant text)
RETURNS jsonb LANGUAGE plpgsql STABLE
SET search_path TO pg_catalog
AS $$
DECLARE
  ceiling text := current_setting('app.privacy_ceiling');
  rows_in_play jsonb;
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,m,v,NULL,NULL,required_grant) IS NOT TRUE
    THEN RETURN NULL; END IF;
  PERFORM set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene","operator_evidence"]}',true);
  SELECT coalesce(jsonb_agg(jsonb_build_array(partition_sequence::text,encode(event_bytes,'base64'))
    ORDER BY partition_sequence),'[]') INTO rows_in_play
  FROM clockgrove.events
  WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND partition_id=p
    AND partition_sequence > from_sequence AND partition_sequence <= through_sequence
    AND (privacy_class='public_scene' OR
      (privacy_class='operator_evidence' AND event_type IN ('visitor.sense','visitor.holding')));
  PERFORM set_config('app.privacy_ceiling',ceiling,true);
  RETURN rows_in_play;
END
$$;
REVOKE ALL ON FUNCTION clockgrove.look_replay(text,text,text,text,text,text,text,bigint,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.look_replay(text,text,text,text,text,text,text,bigint,bigint,text) TO clockgrove_runtime;
