-- A belief about a deed is found and recalled by who did what, whose it was and who told it (issue 2175).
CREATE FUNCTION clockgrove.deed_words(kind text, deed jsonb) RETURNS text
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
$$;

REVOKE ALL ON FUNCTION clockgrove.deed_words(kind text, deed jsonb) FROM PUBLIC;
GRANT ALL ON FUNCTION clockgrove.deed_words(kind text, deed jsonb) TO clockgrove_runtime;

CREATE OR REPLACE FUNCTION clockgrove.cognitive_search_text(row_event_type text, row_payload jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT CASE row_event_type
    WHEN 'BeliefRevised' THEN format(
      'belief %s (%s, confidence %s)',
      CASE WHEN row_payload ? 'deed' THEN clockgrove.deed_words(
        row_payload -> 'proposition' ->> 'relation', row_payload -> 'deed')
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
