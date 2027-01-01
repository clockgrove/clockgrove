CREATE INDEX receipts_visit_latest ON clockgrove.command_receipts
  (tenant_id, (target_address->>'worldId'), (target_address->>'timelineId'),
   (referee_dispatch#>>'{route,partitionId}'), routed_space_id,
   (attribution->>'principalId'), (attribution->>'worldMembershipId'), (attribution->>'personaId'),
   committed_at DESC, command_id DESC)
  WHERE referee_dispatch IS NOT NULL AND authority_decision_id IS NOT NULL;

CREATE INDEX events_visit_latest ON clockgrove.journal_events
  (tenant_id, world_id, timeline_id, partition_id, space_id, principal_id,
   partition_sequence DESC)
  WHERE event_type LIKE 'visitor.%' OR (event_type='VisitorSpeech' AND NOT payload ? 'speakerActorId')
    OR (event_type='VisitorTransition' AND payload->>'kind'='moved');

-- RLS cannot push JSON extraction into an index condition. Enforce the receipt
-- and decision tenant policy here and return only the current visitor's latest ruling metadata.
CREATE FUNCTION clockgrove.latest_referee_command(t text, w text, tl text, part text, space text,
  membership text, persona text, earlier text[]) RETURNS TABLE(command_id text, names jsonb, committed_at timestamptz)
ROWS 1 LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path TO pg_catalog, pg_temp AS $$
  SELECT r.command_id, ruling.names, r.committed_at
  FROM clockgrove.command_receipts r
  JOIN LATERAL (
    SELECT d.inputs#>'{referee,clarification}' AS names FROM clockgrove.authority_decisions d
    WHERE d.tenant_id=t AND d.command_id=r.command_id AND d.authority_decision_id=r.authority_decision_id
      AND d.world_id=w AND d.timeline_id=tl AND d.inputs ? 'referee'
    LIMIT 1
  ) ruling ON true
  WHERE clockgrove.has_runtime_context(t) AND r.tenant_id=t
    AND r.referee_dispatch IS NOT NULL AND r.authority_decision_id IS NOT NULL
    AND r.target_address->>'worldId'=w AND r.target_address->>'timelineId'=tl
    AND r.referee_dispatch#>>'{route,partitionId}'=part AND r.routed_space_id=space
    AND r.attribution->>'principalId'=clockgrove.runtime_principal_id()
    AND r.attribution->>'worldMembershipId'=membership AND r.attribution->>'personaId'=persona
    AND r.command_id <> ALL(earlier)
  ORDER BY r.committed_at DESC, r.command_id DESC LIMIT 1
$$;
REVOKE ALL ON FUNCTION clockgrove.latest_referee_command(text,text,text,text,text,text,text,text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION clockgrove.latest_referee_command(text,text,text,text,text,text,text,text[]) TO clockgrove_runtime;
