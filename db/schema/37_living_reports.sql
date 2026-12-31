-- Untrusted app receipts never enter engine accounting. Words have their own read policy.
CREATE TABLE clockgrove.living_reports (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  space_id text NOT NULL,
  principal_id text NOT NULL,
  persona_id text NOT NULL,
  report_id uuid NOT NULL,
  position bigint GENERATED ALWAYS AS IDENTITY,
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  operation text NOT NULL CHECK (operation IN ('not-understood','carried-on') OR operation ~ '^(play|shared)_[a-z0-9_]+$'),
  receipt jsonb NOT NULL,
  has_words boolean NOT NULL,
  appended uuid[] NOT NULL DEFAULT '{}',
  duplicate boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id,world_id,timeline_id,space_id,principal_id,report_id),
  FOREIGN KEY (tenant_id,world_id,timeline_id)
    REFERENCES clockgrove.timelines(tenant_id,world_id,timeline_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX living_reports_identity ON clockgrove.living_reports
  (tenant_id,principal_id,report_id) WHERE NOT duplicate AND operation <> 'carried-on';
CREATE UNIQUE INDEX living_reports_page ON clockgrove.living_reports
  (tenant_id,world_id,timeline_id,space_id,position);

CREATE TABLE clockgrove.living_report_words (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  timeline_id text NOT NULL,
  space_id text NOT NULL,
  principal_id text NOT NULL,
  report_id uuid NOT NULL,
  words text,
  inputs jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant_id,world_id,timeline_id,space_id,principal_id,report_id),
  FOREIGN KEY (tenant_id,world_id,timeline_id,space_id,principal_id,report_id)
    REFERENCES clockgrove.living_reports ON DELETE CASCADE
);

ALTER TABLE clockgrove.living_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.living_reports FORCE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.living_report_words ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.living_report_words FORCE ROW LEVEL SECURITY;
CREATE POLICY living_report_write ON clockgrove.living_reports FOR INSERT
  WITH CHECK (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id());
CREATE POLICY living_words_write ON clockgrove.living_report_words FOR INSERT
  WITH CHECK (clockgrove.has_runtime_context(tenant_id) AND principal_id = clockgrove.runtime_principal_id());
CREATE POLICY living_report_read ON clockgrove.living_reports FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id,'operator_evidence'));
CREATE POLICY living_words_read ON clockgrove.living_report_words FOR SELECT
  USING (clockgrove.runtime_can_access(tenant_id,'operator_evidence') AND clockgrove.privacy_allows('conversation'));
GRANT INSERT, SELECT ON clockgrove.living_reports, clockgrove.living_report_words TO clockgrove_runtime;

-- Passage changes the token's space but keeps the same world and timeline.
CREATE INDEX living_reports_append ON clockgrove.living_reports
  (tenant_id,world_id,timeline_id,principal_id,report_id);

-- Serialize concurrent batches on the original receipt. Only the caller's own
-- client evidence can change, without granting reads of operator evidence.
CREATE FUNCTION clockgrove.append_living_calls(w text, tl text, s text, persona text, report uuid, batch uuid, calls jsonb, texts jsonb, measurements jsonb)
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
REVOKE ALL ON FUNCTION clockgrove.append_living_calls(text,text,text,text,uuid,uuid,jsonb,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.append_living_calls(text,text,text,text,uuid,uuid,jsonb,jsonb,jsonb) TO clockgrove_runtime;

-- A watcher has no command receipt. A refusal can also precede command admission.
-- Finish only the caller's pending leave, without exposing or replacing its calls.
CREATE FUNCTION clockgrove.finish_living_leave(w text, tl text, s text, persona text, cmd text, outcome text, refusal text)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog AS $$
  UPDATE clockgrove.living_reports
    SET receipt = receipt || jsonb_strip_nulls(jsonb_build_object('status',outcome,'code',refusal))
    WHERE clockgrove.has_runtime_context(clockgrove.runtime_tenant_id())
      AND (tenant_id,world_id,timeline_id,space_id,principal_id,persona_id)
        = (clockgrove.runtime_tenant_id(),w,tl,s,clockgrove.runtime_principal_id(),persona)
      AND operation IN ('play_leave','shared_leave')
      AND receipt->>'status'='departing' AND receipt->>'commandId'=cmd
      AND outcome IN ('committed','refused','pending');
$$;
REVOKE ALL ON FUNCTION clockgrove.finish_living_leave(text,text,text,text,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.finish_living_leave(text,text,text,text,text,text,text) TO clockgrove_runtime;

-- The queue forgets refusals without receipts. Serialize a late report with settlement
-- on the queue row, so either the insert or the settling transaction records the code.
CREATE INDEX living_reports_waiting ON clockgrove.living_reports (tenant_id, (receipt->>'commandId'))
  WHERE receipt->>'status' = 'waiting';

CREATE FUNCTION clockgrove.report_waiting_refusal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  code text;
BEGIN
  IF TG_TABLE_NAME = 'living_reports' THEN
    SELECT w.refusal->>'code' INTO code FROM clockgrove.waiting_acts w
      WHERE (w.tenant_id,w.world_id,w.timeline_id,w.space_id,w.principal_id,w.persona_id,w.command_id)
          = (NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.space_id,NEW.principal_id,NEW.persona_id,NEW.receipt->>'commandId')
      FOR SHARE;
    IF code IS NOT NULL THEN
      NEW.receipt := NEW.receipt || jsonb_build_object('status','refused','code',code);
    END IF;
  ELSE
    UPDATE clockgrove.living_reports r
      SET receipt = receipt || jsonb_build_object('status','refused','code',NEW.refusal->>'code')
      WHERE receipt->>'status' = 'waiting'
        AND (r.tenant_id,r.world_id,r.timeline_id,r.space_id,r.principal_id,r.persona_id,r.receipt->>'commandId')
          = (NEW.tenant_id,NEW.world_id,NEW.timeline_id,NEW.space_id,NEW.principal_id,NEW.persona_id,NEW.command_id);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.report_waiting_refusal() FROM PUBLIC;

CREATE TRIGGER living_report_wait BEFORE INSERT ON clockgrove.living_reports
  FOR EACH ROW WHEN (NEW.receipt->>'status' = 'waiting')
  EXECUTE FUNCTION clockgrove.report_waiting_refusal();
CREATE TRIGGER waiting_act_report AFTER UPDATE OF refusal ON clockgrove.waiting_acts
  FOR EACH ROW WHEN (NEW.refusal IS NOT NULL)
  EXECUTE FUNCTION clockgrove.report_waiting_refusal();
