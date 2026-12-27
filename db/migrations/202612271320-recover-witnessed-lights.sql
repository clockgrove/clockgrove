CREATE OR REPLACE FUNCTION clockgrove.recovery_replay_positions(t text, w text, tl text, p text, first_sequence bigint, last_sequence bigint)
RETURNS TABLE(head text, entry jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT r.position_head, CASE WHEN e.event_id IS NULL THEN r.position_entry
    ELSE r.position_entry || jsonb_build_object('physical',jsonb_build_object(
      'commandId',e.command_id,'payload',e.payload,'payloadHash',e.payload_hash,'schemaVersion',e.schema_version,
      'eventBytes',CASE WHEN convert_from(e.event_bytes,'UTF8')::jsonb->>'privacyClass' = e.privacy_class
        THEN convert_from(e.event_bytes,'UTF8') ELSE NULL END)) END
  FROM clockgrove.perception_replay_positions(t, w, tl, p, first_sequence, last_sequence)
    WITH ORDINALITY AS r(position_head, position_entry, position_order)
  LEFT JOIN clockgrove.events e ON (e.tenant_id,e.world_id,e.timeline_id,e.partition_id)=(t,w,tl,p)
    AND e.event_id = r.position_entry->>'eventId'
    AND (e.event_type = 'visitor.holding'
      OR e.event_type = 'visitor.hearing' AND e.payload ? 'observers'
      OR e.event_type = 'visitor.sense' AND e.payload->>'kind' IN ('discovered','light-seen'))
  ORDER BY r.position_order
$$;

CREATE OR REPLACE FUNCTION clockgrove.cognitive_search_text(row_event_type text, row_payload jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT CASE row_event_type
    WHEN 'BeliefRevised' THEN format(
      'belief %s (%s, confidence %s)',
      CASE WHEN row_payload ? 'deed' THEN clockgrove.deed_words(
        row_payload -> 'proposition' ->> 'relation', row_payload -> 'deed',
        (row_payload ->> 'confidence')::integer)
      ELSE format('%s %s %s',
        row_payload -> 'proposition' ->> 'subject',
        row_payload -> 'proposition' ->> 'relation',
        row_payload -> 'proposition' ->> 'object')
      END,
      row_payload ->> 'status',
      row_payload ->> 'confidence')
    WHEN 'EpisodeRecorded' THEN format(
      'episode %s%s %s in %s',
      row_payload ->> 'sourceEventType',
      CASE WHEN row_payload ->> 'sourceEventType' = 'visitor.sense' THEN ' light' ELSE '' END,
      (SELECT string_agg(participant, ' ' ORDER BY ordinal)
         FROM jsonb_array_elements_text(coalesce(row_payload -> 'participants', '[]'::jsonb))
              WITH ORDINALITY AS listed (participant, ordinal)),
      row_payload -> 'place' ->> 'spaceId')
  END
$$;
