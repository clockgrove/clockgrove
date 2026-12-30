-- Operator evidence, independent of the inspected world's lifetime. The admission
-- log still belongs to its world and still enforces the inspector rate limit.
CREATE TABLE clockgrove.inspection_outcomes (
  tenant_id text,
  outcome_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  accessed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  principal_id text,
  world_id text,
  timeline_id text,
  space_hash text,
  operation text NOT NULL,
  status integer NOT NULL,
  allowed boolean NOT NULL,
  page jsonb NOT NULL,
  listed_world_ids text[] NOT NULL,
  copy_timeline_id text,
  conversation_shown boolean NOT NULL,
  calls jsonb NOT NULL
);
ALTER TABLE clockgrove.inspection_outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.inspection_outcomes FORCE ROW LEVEL SECURITY;
CREATE INDEX inspection_outcomes_age ON clockgrove.inspection_outcomes (accessed_at);

-- Even a missing credential needs a record. Never echo or persist unchecked
-- scope strings on a refusal. The caller gets no indication of scope existence.
CREATE FUNCTION clockgrove.record_inspection_outcome(
  who text, t text, w text, tl text, s text, op text, code integer,
  selection jsonb, listed text[], copy_id text, shown boolean, disclosures jsonb
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, clockgrove AS $$
BEGIN
  INSERT INTO clockgrove.inspection_outcomes
    (principal_id,tenant_id,world_id,timeline_id,space_hash,operation,status,allowed,
     page,listed_world_ids,copy_timeline_id,conversation_shown,calls)
  -- A successful read already proved its scope. Preserve it even when expiry
  -- commits between assembling the response and writing this outcome.
  SELECT who, CASE WHEN code BETWEEN 200 AND 299 THEN t ELSE target.tenant_id END,
         CASE WHEN code BETWEEN 200 AND 299 THEN w ELSE target.world_id END,
         CASE WHEN code BETWEEN 200 AND 299 THEN tl ELSE branch.timeline_id END, s,
         op, code, code BETWEEN 200 AND 299, selection, listed, copy_id, shown, disclosures
    FROM (VALUES (1)) seed(n)
    LEFT JOIN clockgrove.worlds target ON (target.tenant_id,target.world_id)=(t,w)
    LEFT JOIN clockgrove.timelines branch ON (branch.tenant_id,branch.world_id,branch.timeline_id)=
      (target.tenant_id,target.world_id,tl);

  -- Same horizon and cleanup batch as record_inspector_access, including anonymous traffic.
  DELETE FROM clockgrove.inspection_outcomes WHERE outcome_id IN (
    SELECT outcome_id FROM clockgrove.inspection_outcomes
     WHERE accessed_at < statement_timestamp() - interval '90 days'
     ORDER BY accessed_at LIMIT 100
  );
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.record_inspection_outcome(text,text,text,text,text,text,integer,jsonb,text[],text,boolean,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.record_inspection_outcome(text,text,text,text,text,text,integer,jsonb,text[],text,boolean,jsonb) TO clockgrove_runtime;
