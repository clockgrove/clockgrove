-- A dispatch may be anchored on another event of the same command. Read the
-- current line, so undo also retires a crossing from publication recovery.
CREATE FUNCTION clockgrove.is_crossing_batch(t text, anchor_id text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  SELECT EXISTS (
    SELECT FROM clockgrove.events AS anchor
      JOIN clockgrove.events AS step USING (tenant_id, command_id)
     WHERE anchor.tenant_id = t AND anchor.event_id = anchor_id
       AND step.event_type IN ('place.departed', 'place.refused')
  )
$$;
REVOKE ALL ON FUNCTION clockgrove.is_crossing_batch(text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION clockgrove.claim_dispatches(claim_channel text, claim_limit integer, claim_owner text, lease_ms integer) RETURNS TABLE(tenant_id text, world_id text, timeline_id text, dispatch_id text, event_id text, channel text, attempt integer, privacy_class text, payload jsonb, correlation_id text, backlog_age_ms bigint)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH unpublished AS (
    SELECT candidate.tenant_id, candidate.dispatch_id, candidate.next_attempt_at
    FROM clockgrove.event_dispatches AS candidate
    JOIN clockgrove.timelines tl USING (tenant_id,world_id,timeline_id)
    WHERE tl.retired_at IS NULL AND candidate.tenant_id = clockgrove.runtime_tenant_id()
      AND candidate.channel = claim_channel
      AND candidate.status IN ('pending', 'leased')
      AND candidate.next_attempt_at <= statement_timestamp()
      AND clockgrove.runtime_can_access(candidate.tenant_id, candidate.privacy_class)
      AND NOT EXISTS (
        SELECT 1 FROM clockgrove.tenant_principals AS principal
         WHERE principal.tenant_id = candidate.tenant_id
           AND principal.principal_id = clockgrove.runtime_principal_id()
           AND principal.system_world_id IS NOT NULL
           AND principal.system_world_id <> candidate.world_id
      )
    ORDER BY candidate.next_attempt_at, candidate.dispatch_id
    LIMIT greatest(claim_limit, 0)
    FOR UPDATE OF candidate SKIP LOCKED
  ),
  lost AS (
    SELECT candidate.tenant_id, candidate.dispatch_id, candidate.next_attempt_at
    FROM clockgrove.event_dispatches AS candidate
    JOIN clockgrove.timelines tl USING (tenant_id,world_id,timeline_id)
    WHERE tl.retired_at IS NULL AND candidate.tenant_id = clockgrove.runtime_tenant_id()
      AND candidate.channel = claim_channel
      AND candidate.channel = 'world-reactions' AND candidate.privacy_class = 'public_scene'
      AND candidate.status = 'delivered' AND candidate.consumed_at IS NULL AND candidate.dead_lettered_at IS NULL
      AND clockgrove.is_crossing_batch(candidate.tenant_id, candidate.event_id)
      AND candidate.next_attempt_at <= statement_timestamp()
      AND clockgrove.runtime_can_access(candidate.tenant_id, candidate.privacy_class)
      AND NOT EXISTS (
        SELECT 1 FROM clockgrove.tenant_principals AS principal
         WHERE principal.tenant_id = candidate.tenant_id
           AND principal.principal_id = clockgrove.runtime_principal_id()
           AND principal.system_world_id IS NOT NULL
           AND principal.system_world_id <> candidate.world_id
      )
    ORDER BY candidate.next_attempt_at, candidate.dispatch_id
    LIMIT greatest(claim_limit, 0)
    FOR UPDATE OF candidate SKIP LOCKED
  ),
  due AS (
    SELECT * FROM unpublished UNION ALL SELECT * FROM lost
    ORDER BY next_attempt_at, dispatch_id
    LIMIT greatest(claim_limit, 0)
  ),
  claimed AS (
    UPDATE clockgrove.event_dispatches AS dispatch
       SET status = 'leased', settled_at = NULL,
           attempts = dispatch.attempts + 1,
           lease_owner = claim_owner,
           next_attempt_at = statement_timestamp()
             + make_interval(secs => greatest(lease_ms, 0) / 1000.0)
      FROM due
     WHERE dispatch.tenant_id = due.tenant_id AND dispatch.dispatch_id = due.dispatch_id
    RETURNING dispatch.tenant_id, dispatch.world_id, dispatch.timeline_id, dispatch.dispatch_id,
      dispatch.event_id, dispatch.channel, dispatch.attempts, dispatch.privacy_class,
      dispatch.payload, due.next_attempt_at AS due_at, dispatch.created_at
  )
  SELECT claimed.tenant_id, claimed.world_id, claimed.timeline_id, claimed.dispatch_id,
    claimed.event_id, claimed.channel, claimed.attempts, claimed.privacy_class, claimed.payload,
    event.correlation_id,
    floor(extract(epoch FROM statement_timestamp() - claimed.created_at) * 1000)::bigint
  FROM claimed
  JOIN clockgrove.events AS event
    ON event.tenant_id = claimed.tenant_id AND event.event_id = claimed.event_id
  ORDER BY claimed.due_at, claimed.dispatch_id;
$$;

CREATE OR REPLACE FUNCTION clockgrove.due_world_reaction_principals(p_tenant text, p_limit integer) RETURNS TABLE(tenant_id text, principal_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'clockgrove'
    AS $$
  WITH due AS (
    SELECT dispatch.tenant_id, dispatch.world_id
      FROM clockgrove.event_dispatches AS dispatch
     JOIN clockgrove.timelines tl USING (tenant_id, world_id, timeline_id)
     WHERE tl.retired_at IS NULL AND (p_tenant IS NULL OR dispatch.tenant_id = p_tenant)
       AND dispatch.channel = 'world-reactions' AND dispatch.privacy_class = 'public_scene'
       AND (dispatch.status IN ('pending', 'leased') OR
            (dispatch.status = 'delivered' AND dispatch.consumed_at IS NULL AND dispatch.dead_lettered_at IS NULL
             AND clockgrove.is_crossing_batch(dispatch.tenant_id, dispatch.event_id)))
       AND dispatch.next_attempt_at <= statement_timestamp()
     ORDER BY dispatch.next_attempt_at, dispatch.tenant_id, dispatch.dispatch_id
     LIMIT greatest(p_limit, 0)
  )
  SELECT DISTINCT due.tenant_id, principal.principal_id
    FROM due JOIN clockgrove.tenant_principals AS principal
      ON principal.tenant_id = due.tenant_id AND principal.system_world_id = due.world_id
   ORDER BY due.tenant_id, principal.principal_id
$$;
