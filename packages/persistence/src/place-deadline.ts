import type { LivePartition } from "@clockgrove/application";

export function leastDue(deadlines: readonly (bigint | null)[]): bigint | null {
  return deadlines.reduce<bigint | null>(
    (least, due) => (due !== null && (least === null || due < least) ? due : least),
    null,
  );
}

/**
 * The earliest deadline among the state's processes, promises, claims, orders, offers and materials: what PostgreSQL
 * derives from the stored document as `partition_states.next_process_due_at` (`clockgrove.world_process_deadline`).
 */
export function processDeadline(
  {
    processes,
    deliveries,
    promises,
    claims,
    commons,
    orders,
    trades,
    pursuits,
    residentRounds,
    elements,
  }: LivePartition["head"],
  includeProcesses = true,
): bigint | null {
  const exposure = elements && elements.integratedAt + elements.intervalMs;
  return leastDue([
    exposure !== undefined && exposure <= 0x7fff_ffff_ffff_ffffn ? exposure : null,
    ...(includeProcesses ? (processes ?? []) : []).map(({ nextAt }) => nextAt),
    ...(deliveries ?? []).map(({ nextAt }) => nextAt),
    ...(promises ?? []).map(({ deadline }) => deadline),
    ...(claims ?? []).map(({ deadline }) => deadline),
    ...(commons?.proposals ?? []).map(({ closesAt }) => BigInt(closesAt)),
    ...(orders ?? []).map(({ nextAt }) => nextAt),
    ...(trades ?? []).map(({ deadline }) => deadline),
    ...(residentRounds ?? []).map(({ nextAt }) => nextAt),
    ...(pursuits ?? []).map(({ nextAt }) => nextAt),
  ]);
}

/**
 * Whether a command may pass the next step of an order, given when the earliest falls due: the step
 * then reads what visitors hold, what burns and where each visitor is.
 */
export function passesOrder(
  nextAt: bigint | null | undefined,
  { type, payload }: { readonly type: string; readonly payload: unknown },
): boolean {
  if (nextAt === null || nextAt === undefined || type.startsWith("visitor.")) return false;
  const { targetTime } = (payload ?? {}) as { readonly targetTime?: unknown };
  return typeof targetTime !== "bigint" || nextAt <= targetTime;
}

/** When the next step of an order falls due, from a partition's own orders. */
export const nextStepAt = (orders: LivePartition["head"]["orders"] = []): bigint | null =>
  leastDue(orders.map(({ nextAt }) => nextAt));

/** The earliest deadline or reminder of a game's round, in wall milliseconds, independent of the simulation schedule. */
export function gameDeadline(games: LivePartition["head"]["games"]): bigint | null {
  return leastDue(
    (games?.open ?? []).flatMap(({ turn }) =>
      [turn?.deadline, turn?.remindAt].map((at) => (at ? BigInt(at) : null)),
    ),
  );
}
