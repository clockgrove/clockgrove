-- Keep historical receipts and their protected text, counting only the first.
ALTER TABLE clockgrove.living_reports ADD COLUMN duplicate boolean NOT NULL DEFAULT false;
WITH ranked AS (
  SELECT position, row_number() OVER (PARTITION BY tenant_id,principal_id,report_id ORDER BY position) AS ordinal
  FROM clockgrove.living_reports WHERE operation <> 'carried-on'
)
UPDATE clockgrove.living_reports r SET duplicate=true
FROM ranked WHERE r.position=ranked.position AND ranked.ordinal > 1;
CREATE UNIQUE INDEX living_reports_identity ON clockgrove.living_reports
  (tenant_id,principal_id,report_id) WHERE NOT duplicate AND operation <> 'carried-on';

CREATE OR REPLACE FUNCTION clockgrove.append_living_calls(w text, tl text, s text, persona text, report uuid, batch uuid, calls jsonb, texts jsonb, measurements jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  t text := clockgrove.runtime_tenant_id();
  batches uuid[];
  origin_world text;
  origin_timeline text;
  origin_space text;
  origin_persona text;
  prior integer;
BEGIN
  BEGIN
    SELECT world_id, timeline_id, space_id, persona_id, appended, jsonb_array_length(receipt->'modelCalls')
      INTO STRICT origin_world, origin_timeline, origin_space, origin_persona, batches, prior
      FROM clockgrove.living_reports
      WHERE clockgrove.has_runtime_context(t)
        AND (tenant_id,principal_id,report_id) = (t,clockgrove.runtime_principal_id(),report)
        AND NOT duplicate AND operation <> 'carried-on'
      FOR UPDATE;
  EXCEPTION WHEN no_data_found OR too_many_rows THEN
    RETURN NULL;
  END;
  -- Personas are world-specific. Check the original persona's membership across worlds.
  IF origin_world = w AND origin_persona <> persona THEN RETURN NULL; END IF;
  IF (origin_world,origin_timeline,origin_space) <> (w,tl,s) AND NOT EXISTS (
    SELECT 1 FROM clockgrove.world_memberships m
      WHERE (m.tenant_id,m.world_id,m.timeline_id,m.space_id,m.principal_id,m.persona_id)
        = (t,origin_world,origin_timeline,origin_space,clockgrove.runtime_principal_id(),origin_persona)
        AND clockgrove.membership_in_force(m)
        AND ('runtime:world-command' = ANY(m.grants)
          OR (origin_world <> w AND 'runtime:private-world-entry' = ANY(m.grants)))
  ) THEN RETURN NULL; END IF;
  IF NOT batch = ANY(batches) THEN
    -- Bound owner reads to four request payloads per receipt, including the original.
    IF cardinality(batches) >= 3 THEN RETURN NULL; END IF;
    UPDATE clockgrove.living_report_words
      SET inputs=inputs || coalesce((
        SELECT jsonb_object_agg(prior + key::integer,value) FROM jsonb_each(texts)
      ),'{}'::jsonb)
      WHERE (tenant_id,world_id,timeline_id,space_id,principal_id,report_id)
        = (t,origin_world,origin_timeline,origin_space,clockgrove.runtime_principal_id(),report);
    UPDATE clockgrove.living_reports
      -- A later batch can supply missing measurements but cannot revise them.
      SET receipt=jsonb_strip_nulls(jsonb_build_object(
            'elapsedMs',measurements->'elapsedMs','answerBytes',measurements->'answerBytes'
          )) || jsonb_set(receipt,'{modelCalls}',(receipt->'modelCalls') || calls),
          appended=array_append(appended,batch)
      WHERE (tenant_id,world_id,timeline_id,space_id,principal_id,report_id)
        = (t,origin_world,origin_timeline,origin_space,clockgrove.runtime_principal_id(),report);
    RETURN true;
  END IF;
  RETURN false;
END;
$$;
