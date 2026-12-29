DO $upgrade$
DECLARE
  body text := pg_get_functiondef('clockgrove.commit_place_batch(jsonb,jsonb,jsonb,json,text)'::regprocedure);
  marker text := $marker$    -- A listener of a physical act is judged for that act's own open command, as `begin_command` opens it.$marker$;
BEGIN
  IF length(body) - length(replace(body, marker, '')) <> length(marker) THEN
    RAISE EXCEPTION 'expected one visitor check in commit_place_batch';
  END IF;
  EXECUTE replace(body, marker, $settle$    -- Settle provisional entry under this visitor's identity, atomically with the join receipt.
    IF v_act->>'commandType' = 'visitor.join' THEN
      PERFORM clockgrove.settle_entry(v_tenant, v_world, v_timeline, v_act->>'outcome' = 'committed');
    END IF;
$settle$ || marker);
END
$upgrade$;
