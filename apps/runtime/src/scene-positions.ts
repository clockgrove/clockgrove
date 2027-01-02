import type {
  PartitionScope,
  RuntimeAuthorizationContext,
  StoredEvent,
} from "@clockgrove/application";
import {
  JOURNAL_WINDOW,
  type PostgreSqlClient,
  type PostgreSqlObjectHistoryReader,
  withClientTransaction,
} from "@clockgrove/persistence";

/**
 * A scene cursor counts neither a sealed edit nor the private holding paired with
 * a submission. A withdrawal and the early close each have just one marker.
 * Read only public markers, including those behind an undo (journal positions
 * are never reused). Collapse consecutive edits at the same feed position.
 */
export async function scenePositions(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: PartitionScope,
  head: bigint,
  /** Omitted for snapshots and fresh subscriptions, which only need the total. */
  from?: bigint,
) {
  // For a resumed feed, fold the entire prefix into one offset. Only the
  // suffix can contain frames we need to position. No order contents cross RLS.
  const edits = `SELECT partition_sequence AS n,
      CASE WHEN payload #>> '{fact,given}' = 'true' THEN 2 ELSE 1 END AS width
    FROM clockgrove.journal_events
    WHERE tenant_id=$1 AND timeline_id=$2 AND partition_id=$3 AND partition_sequence <= $4
      AND event_type = 'visitor.commons' AND
        (payload #>> '{fact,action}' = 'game-orders' OR
         (payload #>> '{fact,action}' = 'game-turn' AND payload #>> '{fact,turn,closed}' = 'everyone'))`;
  const args = [scope.tenantId, scope.timelineId, scope.partitionId, String(head)];
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    from === undefined
      ? client.query(
          `SELECT '0' AS position, coalesce(sum(width),0)::text AS skipped FROM (${edits}) edits`,
          args,
        )
      : client.query(
          `WITH edits AS (${edits}), cuts AS (
        SELECT n-1+width-sum(width) OVER (ORDER BY n) AS visible, width FROM edits
      )
      SELECT (CASE WHEN visible <= $5 THEN 0 ELSE visible END)::text AS position,
             sum(width)::text AS skipped FROM cuts
      GROUP BY 1`,
          [...args, String(from)],
        ),
  );
  const cuts = (rows as { position: string; skipped: string }[])
    .map((row) => ({
      position: BigInt(row.position),
      skipped: BigInt(row.skipped),
    }))
    .sort((a, b) => (a.position < b.position ? -1 : 1));
  return {
    visible(sequence: bigint) {
      let n = sequence;
      for (const cut of cuts) {
        if (n <= cut.position) break;
        n = n - cut.skipped < cut.position ? cut.position : n - cut.skipped;
      }
      return n;
    },
    sequence(position: bigint) {
      let n = position;
      for (const cut of cuts) {
        if (position < cut.position) break;
        n += cut.skipped;
      }
      return n;
    },
  };
}

/** Page by visible events. A raw page boundary would move even when no action was returned. */
export async function sceneHistoryPage(
  client: PostgreSqlClient,
  reader: PostgreSqlObjectHistoryReader,
  authorization: RuntimeAuthorizationContext,
  scope: PartitionScope,
  head: bigint,
  games: boolean,
  cursor?: string,
) {
  const positions = games
    ? await scenePositions(client, authorization, scope, head, 0n)
    : undefined;
  const visible = (sequence: bigint) => positions?.visible(sequence) ?? sequence;
  const last = visible(head);
  const end = cursor === undefined ? last : BigInt(cursor) - 1n;
  if (end < 0n || end > last) return undefined;
  const size = BigInt(JOURNAL_WINDOW);
  const after = end > size ? end - size : 0n;
  const floor = positions?.sequence(after) ?? after;
  const events: StoredEvent[] = [];
  // Each read consumes at least one public position. Jump over any run of
  // edits at the boundary, however many times the same seat resubmitted.
  for (let remaining = end; remaining > after; ) {
    const to = positions ? positions.sequence(remaining - 1n) + 1n : remaining;
    const page = await reader.read(authorization, scope, to + 1n, floor);
    for (const event of page.events) {
      if (visible(event.partitionSequence) !== visible(event.partitionSequence - 1n))
        events.push(event);
    }
    remaining = to - floor <= size ? after : visible(to - size);
  }
  return { events, visible, beforeSequence: after > 0n ? after + 1n : null };
}
