-- A character asked again how it knows something looks up the line in which it last gave that source. This index
-- finds the lines that gave one among all of a place's events (issue 1989).

CREATE INDEX events_sources_said_idx ON clockgrove.events USING btree (tenant_id, timeline_id, partition_id, principal_id, partition_sequence) WHERE ((event_type = 'VisitorSpeech'::text) AND (payload ? 'sources'::text));
