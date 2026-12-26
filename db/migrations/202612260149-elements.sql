INSERT INTO clockgrove.event_type_uses (event_type, use) VALUES ('elements.changed', 'replayed');

CREATE OR REPLACE FUNCTION clockgrove.world_process_deadline(p_document jsonb) RETURNS bigint
    LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $_$
DECLARE
  v_header jsonb;
  v_state jsonb;
  v_elements jsonb;
  v_exposure numeric;
  v_processes jsonb;
  v_section text;
  v_field text;
  v_cursor jsonb;
  v_next jsonb;
  v_due bigint;
  v_min bigint;
BEGIN
  SELECT entry->1 INTO v_header
    FROM jsonb_array_elements(p_document->1) AS entry WHERE entry->>0 = 'header';
  SELECT entry->1 INTO v_state
    FROM jsonb_array_elements(v_header->1) AS entry WHERE entry->>0 = 'state';
  SELECT entry->1 INTO v_elements
    FROM jsonb_array_elements(v_state->1) AS entry WHERE entry->>0 = 'elements';
  IF v_elements IS NOT NULL THEN
    SELECT sum((entry->1->>1)::bigint) INTO v_exposure
      FROM jsonb_array_elements(v_elements->1) AS entry
      WHERE entry->>0 IN ('integratedAt', 'intervalMs') AND entry->1->>0 = 'bigint'
      HAVING count(*) = 2;
    IF v_exposure IS NULL THEN
      RAISE EXCEPTION 'malformed material deadline' USING ERRCODE = '22023';
    END IF;
    IF v_exposure <= 9223372036854775807 THEN v_min := v_exposure::bigint; END IF;
  END IF;
  FOREACH v_section IN ARRAY ARRAY['processes', 'promises', 'claims', 'orders'] LOOP
    v_field := CASE WHEN v_section IN ('processes', 'orders') THEN 'nextAt' ELSE 'deadline' END;
    SELECT entry->1 INTO v_processes
      FROM jsonb_array_elements(v_state->1) AS entry WHERE entry->>0 = v_section;
    IF v_processes IS NULL THEN CONTINUE; END IF;
    IF v_processes->>0 IS DISTINCT FROM 'array'
       OR jsonb_typeof(v_processes->1) IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'malformed process cursor list' USING ERRCODE = '22023';
    END IF;
    FOR v_cursor IN SELECT value FROM jsonb_array_elements(v_processes->1) LOOP
      IF v_cursor->>0 IS DISTINCT FROM 'record'
         OR jsonb_typeof(v_cursor->1) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'malformed process cursor' USING ERRCODE = '22023';
      END IF;
      SELECT entry->1 INTO v_next
        FROM jsonb_array_elements(v_cursor->1) AS entry WHERE entry->>0 = v_field;
      IF v_field = 'nextAt' AND v_next = '["null"]'::jsonb THEN CONTINUE; END IF;
      IF v_next IS NULL OR v_next->>0 IS DISTINCT FROM 'bigint'
         OR jsonb_array_length(v_next) <> 2 OR v_next->>1 !~ '^(0|[1-9][0-9]*)$' THEN
        RAISE EXCEPTION 'malformed process deadline' USING ERRCODE = '22023';
      END IF;
      v_due := (v_next->>1)::bigint;
      v_min := least(v_min, v_due);
    END LOOP;
  END LOOP;
  RETURN v_min;
END;
$_$;

ALTER TABLE clockgrove_birth.birth_state_sections DROP CONSTRAINT birth_state_sections_section_check;
ALTER TABLE clockgrove_birth.birth_state_sections
    ADD CONSTRAINT birth_state_sections_section_check CHECK ((section = ANY (ARRAY['environment'::text, 'ecology'::text, 'wellbeing'::text, 'lifecycle'::text, 'processes'::text, 'boundaryExchanges'::text, 'surfaces'::text, 'structuralRelationships'::text, 'plots'::text, 'trades'::text, 'claims'::text, 'elements'::text])));
