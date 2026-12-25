/** The value of `name` in a canonical record node. */
function field(node: unknown, name: string): unknown {
  return Array.isArray(node) && Array.isArray(node[1])
    ? (node[1] as unknown[]).find(
        (entry): entry is [string, unknown] => Array.isArray(entry) && entry[0] === name,
      )?.[1]
    : undefined;
}

/** The earliest time `name` gives among a section's items, in a partition's stored document. */
function earliest(document: unknown, section: string, name: string): bigint | null {
  const list = field(field(field(document, "header"), "state"), section);
  if (!Array.isArray(list) || !Array.isArray(list[1])) return null;
  let least: bigint | null = null;
  for (const cursor of list[1] as unknown[]) {
    const next = field(cursor, name);
    if (!Array.isArray(next) || next[0] !== "bigint" || typeof next[1] !== "string") continue;
    const due = BigInt(next[1]);
    if (least === null || due < least) least = due;
  }
  return least;
}

/**
 * The earliest deadline among the document's processes, promises and orders: what PostgreSQL derives
 * as `partition_states.next_process_due_at` (`clockgrove.world_process_deadline`), from the same
 * canonical node.
 */
export function processDeadline(document: unknown): bigint | null {
  let least: bigint | null = null;
  for (const [section, name] of [
    ["processes", "nextAt"],
    ["promises", "deadline"],
    ["orders", "nextAt"],
  ] as const) {
    const due = earliest(document, section, name);
    if (due !== null && (least === null || due < least)) least = due;
  }
  return least;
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

/** When the next step of an order in a partition's stored document falls due. */
export const nextOrderAt = (document: unknown): bigint | null =>
  earliest(document, "orders", "nextAt");

/** The same, from a live partition's own orders. */
export const nextStepAt = (
  orders: readonly { readonly nextAt: bigint | null }[] = [],
): bigint | null =>
  orders.reduce<bigint | null>(
    (least, { nextAt }) => (nextAt !== null && (least === null || nextAt < least) ? nextAt : least),
    null,
  );
