-- A player's notebook has what a character said declining them. That act left no event, only its rejected
-- receipt, and this index finds those few among a tenant's receipts (issue 1989).

CREATE INDEX command_receipts_answered_idx ON clockgrove.command_receipts USING btree (tenant_id, committed_at) WHERE ((status = 'rejected'::text) AND ((result -> 'projectionDelta'::text) ? 'answered'::text));
