-- Rule replay carries who left for another place and who came (issue 1969).
INSERT INTO clockgrove.event_type_uses (event_type, use) VALUES
  ('place.arrived', 'replayed'),
  ('place.departed', 'replayed'),
  ('place.refused', 'replayed'),
  ('place.returned', 'replayed');

-- What a world of many places takes from outside, which its first place hands to the others in order.
CREATE INDEX events_world_inputs_idx ON clockgrove.events (tenant_id, timeline_id, partition_id, partition_sequence)
  WHERE event_type IN ('ClockPolicyChanged', 'weather.changed');
