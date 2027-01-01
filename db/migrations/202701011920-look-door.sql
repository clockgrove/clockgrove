-- Bound the latest witness lookup even in a long-lived place with no doors.
CREATE INDEX events_door_witness_idx ON clockgrove.journal_events
  (tenant_id, timeline_id, partition_id, space_id, (payload->>'principalId'), partition_sequence DESC)
  WHERE event_type='visitor.sense' AND payload->>'kind'='door-seen';

-- As in withVisitorEvidence, the evidence ceiling applies only to the listener's
-- query. Function exit restores the caller's ceiling before any other projection.
CREATE OR REPLACE FUNCTION clockgrove.look_hearing(t text,w text,tl text,p text,s text,m text,v text,through_sequence bigint,required_grant text)
RETURNS jsonb LANGUAGE plpgsql STABLE
SET search_path TO pg_catalog
AS $$
DECLARE
  ceiling text := current_setting('app.privacy_ceiling');
  changes jsonb;
  door text;
BEGIN
  IF clockgrove.runtime_can_access(t,'public_scene') IS NOT TRUE
    OR clockgrove.visitor_authorized(t,w,tl,p,s,m,v,NULL,NULL,required_grant) IS NOT TRUE
    THEN RETURN '{"changes":[],"door":"0"}'; END IF;
  PERFORM set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["public_scene","operator_evidence"]}',true);
  SELECT coalesce(jsonb_agg(heard ORDER BY heard.sequence::bigint),'[]')
  INTO changes FROM (
    SELECT partition_sequence::text AS sequence, simulation_time::text AS "simulationTime",
           event_id AS "eventId", command_id AS "commandId", attribution, event_type AS type,
           payload, payload_hash AS "payloadHash"
    FROM clockgrove.journal_events AS events
    WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND partition_id=p AND space_id=s
      AND event_type='visitor.hearing' AND partition_sequence <= $8
      AND payload->>'principalId'=clockgrove.runtime_principal_id()
      AND payload->>'worldMembershipId'=m AND payload->>'personaId'=v
      AND NOT EXISTS (SELECT FROM clockgrove.taken_back gone
        WHERE (gone.tenant_id,gone.timeline_id,gone.partition_id)=(t,tl,p)
          AND gone.after_sequence < events.partition_sequence
          AND gone.through_sequence >= events.partition_sequence)
  ) heard;
  SELECT partition_sequence::text INTO door
  FROM clockgrove.journal_events AS events
  WHERE tenant_id=t AND world_id=w AND timeline_id=tl AND partition_id=p AND space_id=s
    AND event_type='visitor.sense' AND payload->>'kind'='door-seen'
    AND payload->>'principalId'=clockgrove.runtime_principal_id()
    AND payload->>'worldMembershipId'=m AND payload->>'personaId'=v
    AND partition_sequence <= through_sequence
    AND NOT EXISTS (SELECT FROM clockgrove.taken_back gone
      WHERE (gone.tenant_id,gone.timeline_id,gone.partition_id)=(t,tl,p)
        AND gone.after_sequence < events.partition_sequence
        AND gone.through_sequence >= events.partition_sequence)
  ORDER BY events.partition_sequence DESC LIMIT 1;
  PERFORM set_config('app.privacy_ceiling',ceiling,true);
  RETURN jsonb_build_object('changes',changes,'door',coalesce(door,'0'));
END
$$;
REVOKE ALL ON FUNCTION clockgrove.look_hearing(text,text,text,text,text,text,text,bigint,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.look_hearing(text,text,text,text,text,text,text,bigint,text) TO clockgrove_runtime;
