-- Only the migrator handles the approved staging jobs' hand-off.
CREATE SCHEMA clockgrove_qualification;

CREATE TABLE clockgrove_qualification.wave5_checkpoint (
  singleton boolean PRIMARY KEY CHECK (singleton),
  scope jsonb NOT NULL,
  candidate text NOT NULL,
  run_id text NOT NULL,
  completed_at timestamptz NOT NULL,
  revision bigint NOT NULL CHECK (revision >= 0),
  attachment_id uuid NOT NULL
);
