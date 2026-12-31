-- Whoever may delete a world has no right of their own to its inspection records.
ALTER FUNCTION clockgrove.retire_world_inspections() SECURITY DEFINER;
