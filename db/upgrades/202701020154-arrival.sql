-- Both a batch insert and a lone decision can see the destination before
-- the dispatch arrives. Never make that absence an idempotent refusal.
CREATE FUNCTION clockgrove.wait_for_arrival() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog AS $$
DECLARE
  person text := NEW.attribution->>'principalId';
  tl text := NEW.target_address->>'timelineId';
BEGIN
  -- As in world_players, a body remains in every visited place. Only
  -- the latest live placement counts, and a final exit ends the stay.
  IF (SELECT e.payload->>'crossing'='departs' AND NOT EXISTS (
        SELECT FROM clockgrove.journal_events ended
        WHERE (ended.tenant_id,ended.timeline_id,ended.principal_id)=(NEW.tenant_id,tl,person)
          AND ended.event_type IN ('VisitorTransition','visitor.ended') AND ended.payload ? 'forGood'
          AND ended.journal_position >= e.journal_position)
      FROM clockgrove.partition_state_rows body
      CROSS JOIN LATERAL (
        SELECT placed.payload, placed.journal_position FROM clockgrove.events placed
        WHERE placed.tenant_id=NEW.tenant_id AND placed.timeline_id=tl
          AND placed.world_id=NEW.target_address->>'worldId'
          AND placed.event_id=(SELECT field->1->>1 FROM jsonb_array_elements(body.value->1) field WHERE field->>0='placedBy')
        OFFSET 0
      ) e
      WHERE body.tenant_id=NEW.tenant_id AND body.timeline_id=tl AND body.collection='visitor'
        AND CASE WHEN body.collection='visitor' THEN body.row_key::jsonb->>0 END=person
      ORDER BY e.journal_position DESC LIMIT 1) THEN
    RAISE EXCEPTION 'player in transit' USING ERRCODE='CG043';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION clockgrove.wait_for_arrival() FROM PUBLIC;

CREATE TRIGGER command_receipts_wait_for_arrival BEFORE INSERT OR UPDATE OF status ON clockgrove.command_receipts
  FOR EACH ROW WHEN (NEW.status='rejected' AND NEW.result#>>'{value,refusal,code}' IN ('not-joined','other-place'))
  EXECUTE FUNCTION clockgrove.wait_for_arrival();
