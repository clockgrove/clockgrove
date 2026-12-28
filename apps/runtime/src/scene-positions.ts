import type { PartitionScope, RuntimeAuthorizationContext } from "@clockgrove/application";
import { type PostgreSqlClient, withClientTransaction } from "@clockgrove/persistence";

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
