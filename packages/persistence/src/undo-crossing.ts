import { applyKeptClosures, closuresHere, type PlaceCargo, undoneFactOf } from "@clockgrove/domain";

/** A departure restored by undo travels with the closures the undo kept for its passengers.
 * Each place records a clock change in the same transaction as the world's undone fact. Look
 * back only as far as the departure, using events_clock_policy_idx and events_commit_order_idx.
 * Each undo compares with the original cargo, so the latest one suffices. */
export const KEPT_ON_WAY = `(SELECT undo.payload->'fact' FROM clockgrove.events AS undo
  WHERE (undo.tenant_id, undo.world_id, undo.timeline_id) = (event.tenant_id, event.world_id, event.timeline_id)
    AND undo.transaction_id = (
      SELECT change.transaction_id FROM clockgrove.events AS change
       WHERE (change.tenant_id, change.timeline_id, change.partition_id) = (event.tenant_id, event.timeline_id, event.partition_id)
         AND change.partition_sequence > event.partition_sequence
         AND change.event_type = 'ClockPolicyChanged' AND change.payload->>'reason' = 'Undo'
       ORDER BY change.partition_sequence DESC LIMIT 1)
    AND undo.event_type = 'visitor.commons' AND undo.payload #>> '{fact,action}' = 'undone')`;

export function cargoAfterUndo(cargo: PlaceCargo, fact: unknown) {
  return applyKeptClosures(cargo, closuresHere(cargo, undoneFactOf(fact)?.closures));
}
