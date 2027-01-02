-- Keep demand on the job until its price is known. A painting keeps accumulating
-- asks after settlement so the author can rank scenes across painter changes.
ALTER TABLE clockgrove.world_media ADD COLUMN joins bigint NOT NULL DEFAULT 0;
ALTER TABLE clockgrove.world_media ADD COLUMN failure text;
ALTER TABLE clockgrove.rerun_budgets ADD COLUMN media_failure text;
ALTER TABLE clockgrove.media_shelf ADD COLUMN asks bigint NOT NULL DEFAULT 1,
  ADD COLUMN make_reason text;
CREATE INDEX media_painted_places ON clockgrove.media_shelf(tenant_id,world_id,place,light)
  WHERE kind='painting' AND holder IS NULL AND state='kept';

CREATE TABLE clockgrove.media_counters (
  tenant_id text NOT NULL,
  world_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('painting','sound')),
  outcome text NOT NULL CHECK (outcome IN ('shipped','missing','shelf','joined','made','failed')),
  reason text NOT NULL CHECK (reason IN ('','first','differs','look-changed','private')),
  total bigint NOT NULL CHECK (total >= 0),
  microusd numeric NOT NULL CHECK (microusd >= 0),
  PRIMARY KEY (tenant_id,world_id,kind,outcome,reason),
  FOREIGN KEY (tenant_id,world_id) REFERENCES clockgrove.worlds ON DELETE CASCADE
);
ALTER TABLE clockgrove.media_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.media_counters FORCE ROW LEVEL SECURITY;

CREATE FUNCTION clockgrove.count_media(t text,town text,k text,o text,amount numeric,
  why text DEFAULT '',n bigint DEFAULT 1) RETURNS void
LANGUAGE sql SET search_path TO pg_catalog AS $$
  INSERT INTO clockgrove.media_counters VALUES(t,town,k,o,why,n,amount)
  ON CONFLICT (tenant_id,world_id,kind,outcome,reason) DO UPDATE
    SET total=media_counters.total+excluded.total, microusd=media_counters.microusd+excluded.microusd
$$;
REVOKE ALL ON FUNCTION clockgrove.count_media(text,text,text,text,numeric,text,bigint) FROM PUBLIC;

CREATE FUNCTION clockgrove.shipped_media(t text,w text,k text,cost bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
BEGIN
  PERFORM clockgrove.require_media_account(t,w);
  PERFORM clockgrove.count_media(t,clockgrove.governing_world(t,w),k,
    CASE WHEN cost IS NULL THEN 'missing' ELSE 'shipped' END,coalesce(cost,0));
END $$;
REVOKE ALL ON FUNCTION clockgrove.shipped_media(text,text,text,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.shipped_media(text,text,text,bigint) TO clockgrove_runtime;

CREATE FUNCTION clockgrove.media_totals(t text,town text,k text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO pg_catalog AS $$
  SELECT jsonb_build_object(
    'shipped',coalesce(sum(total) FILTER (WHERE outcome='shipped'),0),
    'shelf',coalesce(sum(total) FILTER (WHERE outcome='shelf'),0),
    'joined',coalesce(sum(total) FILTER (WHERE outcome='joined'),0),
    'made',coalesce(sum(total) FILTER (WHERE outcome='made'),0),
    'failed',coalesce(sum(total) FILTER (WHERE outcome='failed'),0),
    'madeMicrousd',coalesce(sum(microusd) FILTER (WHERE outcome='made'),0),
    'failedMicrousd',coalesce(sum(microusd) FILTER (WHERE outcome='failed'),0),
    'savedMicrousd',coalesce(sum(microusd) FILTER (WHERE outcome IN ('shipped','shelf','joined')),0)
  ) || CASE WHEN k='painting' THEN jsonb_build_object(
    'missing',coalesce(sum(total) FILTER (WHERE outcome='missing'),0),
    'reasons',jsonb_build_object(
      'first',coalesce(sum(total) FILTER (WHERE outcome='made' AND reason='first'),0),
      'differs',coalesce(sum(total) FILTER (WHERE outcome='made' AND reason='differs'),0),
      'look-changed',coalesce(sum(total) FILTER (WHERE outcome='made' AND reason='look-changed'),0),
      'private',coalesce(sum(total) FILTER (WHERE outcome='made' AND reason='private'),0)))
    ELSE '{}'::jsonb END
  FROM clockgrove.media_counters WHERE tenant_id=t AND world_id=town AND kind=k
$$;
REVOKE ALL ON FUNCTION clockgrove.media_totals(text,text,text) FROM PUBLIC;
