import type { LivePartition } from "@clockgrove/application";

export function leastDue(deadlines: readonly (bigint | null)[]): bigint | null {
  return deadlines.reduce<bigint | null>(
    (least, due) => (due !== null && (least === null || due < least) ? due : least),
    null,
  );
}

/**
 * The earliest deadline among the state's processes, promises and claims: what PostgreSQL derives
 * from the stored document as `partition_states.next_process_due_at` (`clockgrove.world_process_deadline`).
 */
export function processDeadline({
  processes,
  promises,
  claims,
}: LivePartition["head"]): bigint | null {
  return leastDue([
    ...(processes ?? []).map(({ nextAt }) => nextAt),
    ...(promises ?? []).map(({ deadline }) => deadline),
    ...(claims ?? []).map(({ deadline }) => deadline),
  ]);
}
