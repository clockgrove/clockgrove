import type { LivePartition } from "@clockgrove/application";

export function leastDue(deadlines: readonly (bigint | null)[]): bigint | null {
  return deadlines.reduce<bigint | null>(
    (least, due) => (due !== null && (least === null || due < least) ? due : least),
    null,
  );
}

/**
 * The earliest deadline among the state's processes, promises, claims and orders: what PostgreSQL
 * derives from the stored document as `partition_states.next_process_due_at` (`clockgrove.world_process_deadline`).
 */
export function processDeadline({
  processes,
  promises,
  claims,
  orders,
}: LivePartition["head"]): bigint | null {
  return leastDue([
    ...(processes ?? []).map(({ nextAt }) => nextAt),
    ...(promises ?? []).map(({ deadline }) => deadline),
    ...(claims ?? []).map(({ deadline }) => deadline),
    ...(orders ?? []).map(({ nextAt }) => nextAt),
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

/** When the next step of an order falls due, from a live partition's own orders. */
export const nextStepAt = (orders: LivePartition["head"]["orders"] = []): bigint | null =>
  leastDue(orders.map(({ nextAt }) => nextAt));

/** The value of `name` in a canonical record node. */
function field(node: unknown, name: string): unknown {
  return Array.isArray(node) && Array.isArray(node[1])
    ? (node[1] as unknown[]).find(
        (entry): entry is [string, unknown] => Array.isArray(entry) && entry[0] === name,
      )?.[1]
    : undefined;
}

/** The same, from a partition's stored document. */
export function nextOrderAt(document: unknown): bigint | null {
  const orders = field(field(field(document, "header"), "state"), "orders");
  if (!Array.isArray(orders) || !Array.isArray(orders[1])) return null;
  return leastDue(
    (orders[1] as unknown[]).map((order) => {
      const next = field(order, "nextAt");
      return Array.isArray(next) && next[0] === "bigint" && typeof next[1] === "string"
        ? BigInt(next[1])
        : null;
    }),
  );
}
