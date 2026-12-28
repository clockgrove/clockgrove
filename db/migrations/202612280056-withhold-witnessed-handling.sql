-- References omitted from perception may withhold an episode, never select it.
CREATE OR REPLACE FUNCTION clockgrove.episode_event_refs(t text,w text,tl text,episode jsonb) RETURNS text[]
 LANGUAGE sql STABLE SET search_path TO 'pg_catalog','clockgrove' AS $$
 SELECT ARRAY(
  SELECT ref FROM clockgrove.events e
  CROSS JOIN LATERAL unnest(CASE
   WHEN e.event_type='visitor.mobility' AND e.payload ? 'handling' THEN
    ARRAY[e.payload #>> '{action,objectId}',e.payload #>> '{action,containerId}']
   WHEN e.event_type='visitor.commons' AND e.payload ? 'handling' THEN
    ARRAY[e.payload #>> '{fact,gift,objectId}',e.payload #>> '{fact,objectId}']
   ELSE ARRAY(
    SELECT field #>> '{1,1}' FROM jsonb_array_elements(e.payload #> '{kernelEvent,1}') member
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN member->>0='payload' THEN member #> '{1,1}' END) field
    WHERE field->>0 IN ('objectId','subjectId')
   )
  END) ref
  WHERE e.tenant_id=t AND e.world_id=w AND e.timeline_id=tl AND e.event_id=episode->>'sourceEventId'
   AND e.event_type=episode->>'sourceEventType' AND e.privacy_class='public_scene'
   AND ref IS NOT NULL
 )
$$;
