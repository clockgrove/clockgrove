-- Find one partition's events in a simulation-time window without scanning from the head (#1481).
CREATE INDEX events_partition_simulation_time_idx ON clockgrove.events USING btree (tenant_id, timeline_id, partition_id, simulation_time, partition_sequence);
