-- An act in a world of many places is not taken back: each place runs on its own state.
CREATE FUNCTION clockgrove.undo_is_divided(t text, tl text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT count(*) > 1 FROM clockgrove.partition_states s WHERE (s.tenant_id, s.timeline_id) = (t, tl)
$$;
REVOKE ALL ON FUNCTION clockgrove.undo_is_divided(text,text) FROM PUBLIC;
-- Undo asks it in the functions it has, whatever they say besides.
DO $edit$
DECLARE
  one record;
  body text;
BEGIN
  FOR one IN SELECT * FROM (VALUES
      ('clockgrove.may_undo(text,text,boolean)'::regprocedure,
       $a$     AND NOT (running AND clockgrove.undo_is_everyones(clockgrove.runtime_tenant_id(), tl))$a$,
       $b$     AND NOT clockgrove.undo_is_divided(clockgrove.runtime_tenant_id(), tl)
     AND NOT (running AND clockgrove.undo_is_everyones(clockgrove.runtime_tenant_id(), tl))$b$),
      ('clockgrove.take_back(jsonb,boolean)'::regprocedure,
       $a$  PERFORM pg_advisory_xact_lock(hashtextextended('undo/' || t || '/' || tl, 2172));$a$,
       $b$  -- Refused before the lock below, which waits for every place that is writing: no place waits for another.
  IF clockgrove.undo_is_divided(t, tl) THEN
    RETURN jsonb_build_object('refused', CASE WHEN EXISTS (SELECT FROM clockgrove.undo_lines l
      WHERE (l.tenant_id, l.timeline_id) = (t, tl)) THEN 'many-places' ELSE 'not-private' END);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('undo/' || t || '/' || tl, 2172));$b$)) AS edit(made, was, becomes) LOOP
    body := pg_get_functiondef(one.made);
    IF length(body) - length(replace(body, one.was, '')) <> length(one.was) THEN
      RAISE EXCEPTION '% has no one place for the check', one.made;
    END IF;
    EXECUTE replace(body, one.was, one.becomes);
  END LOOP;
END $edit$;
