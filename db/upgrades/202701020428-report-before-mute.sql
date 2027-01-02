-- Leave unknown historical mute boundaries unset.
ALTER TABLE clockgrove.player_mutes ADD COLUMN seen pg_snapshot;
ALTER TABLE clockgrove.player_mutes ALTER COLUMN seen SET DEFAULT pg_current_snapshot();

-- Only the reporter's own mute and prior receipts can establish a pre-mute citation.
CREATE FUNCTION clockgrove.report_before_mute(t text, w text, chosen text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog AS $$
  SELECT clockgrove.runtime_can_access(t,'public_scene') AND EXISTS (
    SELECT FROM clockgrove.player_mutes m
    JOIN clockgrove.journal_events e
      ON (e.tenant_id,e.world_id,e.principal_id)=(m.tenant_id,m.world_id,m.muted_id)
    WHERE (m.tenant_id,m.world_id,m.principal_id)=(t,w,clockgrove.runtime_principal_id())
      AND e.event_id=chosen AND (pg_visible_in_snapshot(e.transaction_id,m.seen) OR EXISTS (
        SELECT FROM clockgrove.visitor_reviews r
        WHERE (r.tenant_id,r.world_id,r.reporter,r.event_id)=(t,w,m.principal_id,chosen)
          AND r.evidence#>>'{moment,category}' <> 'gesture')))
$$;
REVOKE ALL ON FUNCTION clockgrove.report_before_mute(text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.report_before_mute(text,text,text) TO clockgrove_runtime;
