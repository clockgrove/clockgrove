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
  operation text NOT NULL CHECK (operation IN ('play_act','play_look','not-understood','carried-on')),
  receipt jsonb NOT NULL,
  has_words boolean NOT NULL,
  PRIMARY KEY (tenant_id,world_id,timeline_id,space_id,principal_id,report_id),
  FOREIGN KEY (tenant_id,world_id,timeline_id)
    REFERENCES clockgrove.timelines(tenant_id,world_id,timeline_id) ON DELETE CASCADE
);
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
