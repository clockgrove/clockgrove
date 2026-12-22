-- Find one partition's public events in a simulation-time window without scanning from the head (#1481).
-- Public rows only, so reads with no privacy filter (the ecology count) keep their own plans.
CREATE INDEX events_partition_simulation_time_idx ON clockgrove.events USING btree (tenant_id, timeline_id, partition_id, simulation_time, partition_sequence) WHERE (privacy_class = 'public_scene'::text);
