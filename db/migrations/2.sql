-- Hold the scope's counter lock until commit, so no later settlement can
-- become visible first. Keep the counter even when moderation evidence expires.
CREATE TABLE clockgrove.model_delivery_heads (
    tenant_id text NOT NULL,
    world_id text NOT NULL,
    timeline_id text NOT NULL,
    space_id text NOT NULL,
    head bigint NOT NULL CHECK (head > 0),
    PRIMARY KEY (tenant_id, world_id, timeline_id, space_id),
    FOREIGN KEY (tenant_id, world_id, timeline_id)
        REFERENCES clockgrove.timelines(tenant_id, world_id, timeline_id)
);
ALTER TABLE clockgrove.model_delivery_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE clockgrove.model_delivery_heads FORCE ROW LEVEL SECURITY;

ALTER TABLE clockgrove.feature_model_calls ADD COLUMN delivery_position bigint;
ALTER TABLE clockgrove.model_calls ADD COLUMN delivery_position bigint;

-- The column additions hold exclusive locks until commit. Allow only this
-- backfill to update settled rows, leaving all evidence fields untouched.
ALTER TABLE clockgrove.feature_model_calls DISABLE TRIGGER feature_model_calls_immutable;
ALTER TABLE clockgrove.model_calls DISABLE TRIGGER model_calls_settled;

-- Historical commit order is unavailable. Rank both sources together within
-- the inspector's scope so a cursor cannot reveal activity in another scope.
WITH settled AS (
    SELECT tenant_id, world_id, timeline_id, space_id, recorded_at, invocation_id, call_id
    FROM clockgrove.feature_model_calls
    UNION ALL
    SELECT c.tenant_id, c.world_id, r.timeline_id, r.space_id, c.recorded_at, NULL, c.call_id
    FROM clockgrove.model_calls c
    JOIN clockgrove.agent_runs r USING (tenant_id, run_id)
    WHERE c.evidence IS NOT NULL
), ranked AS (
    SELECT *, row_number() OVER (
        PARTITION BY tenant_id, world_id, timeline_id, space_id
        ORDER BY recorded_at, invocation_id, call_id
    ) AS position
    FROM settled
), assign_feature AS (
    UPDATE clockgrove.feature_model_calls f SET delivery_position = r.position
    FROM ranked r
    WHERE f.invocation_id = r.invocation_id
), assign_talk AS (
    UPDATE clockgrove.model_calls c SET delivery_position = r.position
    FROM ranked r
    WHERE r.invocation_id IS NULL AND c.tenant_id = r.tenant_id AND c.call_id = r.call_id
)
INSERT INTO clockgrove.model_delivery_heads (tenant_id, world_id, timeline_id, space_id, head)
SELECT tenant_id, world_id, timeline_id, space_id, max(position)
FROM ranked
GROUP BY tenant_id, world_id, timeline_id, space_id;

ALTER TABLE clockgrove.feature_model_calls ENABLE TRIGGER feature_model_calls_immutable;
ALTER TABLE clockgrove.model_calls ENABLE TRIGGER model_calls_settled;
ALTER TABLE clockgrove.feature_model_calls ALTER COLUMN delivery_position SET NOT NULL;

CREATE INDEX feature_model_calls_delivery ON clockgrove.feature_model_calls
    (tenant_id, world_id, timeline_id, space_id, delivery_position);

CREATE INDEX model_calls_delivery ON clockgrove.model_calls
    (tenant_id, world_id, delivery_position) WHERE evidence IS NOT NULL;

CREATE FUNCTION clockgrove.assign_model_delivery_position() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
DECLARE
  timeline text;
  space text;
BEGIN
  IF NEW.evidence IS NULL THEN
    NEW.delivery_position := NULL;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'model_calls' THEN
    SELECT r.timeline_id, r.space_id INTO STRICT timeline, space
      FROM clockgrove.agent_runs r
     WHERE r.tenant_id = NEW.tenant_id AND r.world_id = NEW.world_id AND r.run_id = NEW.run_id;
  ELSE
    timeline := NEW.timeline_id;
    space := NEW.space_id;
  END IF;
  INSERT INTO clockgrove.model_delivery_heads AS h (tenant_id, world_id, timeline_id, space_id, head)
    VALUES (NEW.tenant_id, NEW.world_id, timeline, space, 1)
    ON CONFLICT (tenant_id, world_id, timeline_id, space_id)
    DO UPDATE SET head = h.head + 1
    RETURNING head INTO NEW.delivery_position;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION clockgrove.assign_model_delivery_position() FROM PUBLIC;
CREATE TRIGGER model_calls_position BEFORE INSERT OR UPDATE ON clockgrove.model_calls
    FOR EACH ROW EXECUTE FUNCTION clockgrove.assign_model_delivery_position();
CREATE TRIGGER feature_model_calls_position BEFORE INSERT ON clockgrove.feature_model_calls
    FOR EACH ROW EXECUTE FUNCTION clockgrove.assign_model_delivery_position();
