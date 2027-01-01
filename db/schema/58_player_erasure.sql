-- Only unfinished work contains the subject. Keep it out of timeline copies,
-- undo and receipts. The claim itself can disappear before a retry.
CREATE TABLE clockgrove.pending_player_erasures (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  principal_id text NOT NULL,
  linked_id text,
  request_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deferred boolean NOT NULL,
  UNIQUE (tenant_id,world_id,principal_id),
  UNIQUE (tenant_id,world_id,linked_id),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove.pending_player_erasures ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.pending_player_erasures FORCE ROW LEVEL SECURITY;

-- Called only after authorization and confirmation. Retirement holds the town
-- and admission locks until commit, including across the lookup and insert.
CREATE FUNCTION clockgrove.begin_player_erasure(t text,w text,p text) RETURNS uuid
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
DECLARE
  held boolean;
  work_id uuid;
  subjects text[];
BEGIN
  held := clockgrove.retire_player_journal(t,w,p);
  UPDATE clockgrove.pending_player_erasures SET deferred=held
    WHERE tenant_id=t AND world_id=w AND (principal_id=p OR linked_id=p)
    RETURNING request_id INTO work_id;
  IF NOT FOUND THEN
    subjects := clockgrove.visitor_principals(t,w,p);
    INSERT INTO clockgrove.pending_player_erasures
      (tenant_id,world_id,principal_id,linked_id,deferred)
      VALUES (t,w,p,subjects[2],held) RETURNING request_id INTO work_id;
  END IF;
  RETURN work_id;
END $$;
REVOKE ALL ON FUNCTION clockgrove.begin_player_erasure(text,text,text) FROM PUBLIC;
