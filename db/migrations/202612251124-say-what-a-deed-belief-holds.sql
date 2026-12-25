-- A belief about a deed is found and recalled by who did what, whose it was and who told it (issue 2175).
CREATE FUNCTION clockgrove.deed_words(kind text, deed jsonb, confidence integer) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  -- The words of deedWords in packages/contracts/src/deeds.ts, each absent part left out.
  SELECT coalesce(deed #>> '{doer,personId}', 'someone ' || (deed #>> '{doer,height}'), 'someone')
    || ' ' || kind
    || CASE WHEN deed ? 'part' THEN ' some of' ELSE '' END
    || CASE WHEN kind = 'shoved' THEN '' ELSE ' ' || coalesce(deed ->> 'thingId', 'something') END
    || CASE WHEN deed ? 'ownerId' THEN
         CASE WHEN kind = 'shoved' THEN ' ' WHEN kind IN ('gave', 'returned') THEN ' to ' ELSE ' of ' END
           || (deed ->> 'ownerId')
         WHEN kind = 'shoved' THEN ' someone' ELSE '' END
    || coalesce(' in ' || (deed ->> 'placeId'), '')
    || coalesce(' toward ' || (deed #>> '{heard,way}'), '')
    || ' ' || coalesce('told by ' || (deed ->> 'tellerId'), deed ->> 'source')
    || coalesce((
      SELECT string_agg(
        '; ' || part.label || ': ' || coalesce('told by ' || (part.known ->> 'tellerId'), part.known ->> 'source')
          || ', confidence ' || (part.known ->> 'confidence'), '' ORDER BY part.place)
        FROM (VALUES (1, 'who', deed -> 'doer'),
          (2, 'what', deed #> '{details,thingId}'),
          (3, 'whose', deed #> '{details,ownerId}'),
          (4, 'where', deed #> '{details,placeId}'),
          (5, 'sound', deed #> '{details,heard}')) AS part (place, label, known)
       WHERE part.known IS NOT NULL
         AND (part.known ->> 'source' IS DISTINCT FROM deed ->> 'source'
           OR part.known ->> 'tellerId' IS DISTINCT FROM deed ->> 'tellerId'
           OR (part.known ->> 'confidence')::integer <> confidence)), '')
$$;

REVOKE ALL ON FUNCTION clockgrove.deed_words(kind text, deed jsonb, confidence integer) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.deed_words(kind text, deed jsonb, confidence integer) TO clockgrove_runtime;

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
      'episode %s %s in %s',
      row_payload ->> 'sourceEventType',
      (SELECT string_agg(participant, ' ' ORDER BY ordinal)
         FROM jsonb_array_elements_text(coalesce(row_payload -> 'participants', '[]'::jsonb))
              WITH ORDINALITY AS listed (participant, ordinal)),
      row_payload -> 'place' ->> 'spaceId')
  END
$$;
