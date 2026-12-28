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
) {
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    client.query(
      `WITH edits AS (
   SELECT partition_sequence AS n,
     CASE WHEN payload #>> '{fact,given}' = 'true' THEN 2 ELSE 1 END AS width
   FROM clockgrove.journal_events
   WHERE tenant_id=$1 AND timeline_id=$2 AND partition_id=$3 AND partition_sequence <= $4
     AND event_type = 'visitor.commons' AND
    (payload #>> '{fact,action}' = 'game-orders' OR
     (payload #>> '{fact,action}' = 'game-turn' AND payload #>> '{fact,turn,closed}' = 'everyone'))
 ), cuts AS (
   SELECT n-1+width-sum(width) OVER (ORDER BY n) AS visible, width FROM edits
 )
 SELECT visible::text AS position, sum(width)::text AS skipped FROM cuts
 GROUP BY visible ORDER BY visible`,
      [scope.tenantId, scope.timelineId, scope.partitionId, String(head)],
    ),
  );
  const cuts = rows.map((row) => ({
    position: BigInt(String(row.position)),
    skipped: BigInt(String(row.skipped)),
  }));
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
