import {
  AuthorizationRefusedError,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import type { TimelineId, WorldId } from "@clockgrove/contracts";
import type { SummaryEventCheckpoint } from "./postgres-summary-events.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

/** One monotone read position per authenticated member and world timeline. */
export class PostgreSqlFeedCursors {
  constructor(private readonly client: PostgreSqlClient) {}

  async readCheckpoint(
    authorization: RuntimeAuthorizationContext,
    worldId: WorldId,
    timelineId: TimelineId,
  ): Promise<SummaryEventCheckpoint & { readonly simulationTime: bigint }> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const { rows } = await this.client.query(
        `SELECT coalesce(c.transaction_id::text,'0') AS transaction_id,
          coalesce(c.journal_position::text,'0') AS journal_position,
          coalesce(c.simulation_time,clockgrove.feed_cursor_baseline(clockgrove.runtime_tenant_id(),$1,$2))::text AS simulation_time
        FROM (VALUES (1)) AS baseline(singleton)
        LEFT JOIN clockgrove.member_feed_cursors c
          ON c.tenant_id=clockgrove.runtime_tenant_id() AND c.world_id=$1 AND c.timeline_id=$2
          AND c.principal_id=clockgrove.runtime_principal_id()`,
        [worldId, timelineId],
      );
      const row = rows[0] as
        | { transaction_id: string; journal_position: string; simulation_time: string }
        | undefined;
      return row
        ? {
            transactionId: BigInt(row.transaction_id),
            journalPosition: BigInt(row.journal_position),
            simulationTime: BigInt(row.simulation_time),
          }
        : { transactionId: 0n, journalPosition: 0n, simulationTime: 0n };
    });
  }

  async advanceCheckpoint(
    authorization: RuntimeAuthorizationContext,
    worldId: WorldId,
    timelineId: TimelineId,
    checkpoint: SummaryEventCheckpoint,
    simulationTime: bigint,
  ): Promise<void> {
    if (checkpoint.transactionId < 0n || checkpoint.journalPosition < 0n || simulationTime < 0n)
      throw new RangeError("negative summary checkpoint");
    await withClientTransaction(this.client, { authorization }, async () => {
      const { rows } = await this.client.query(
        `INSERT INTO clockgrove.member_feed_cursors
        (tenant_id,world_id,timeline_id,principal_id,transaction_id,journal_position,simulation_time)
        VALUES (clockgrove.runtime_tenant_id(),$1,$2,clockgrove.runtime_principal_id(),$3::xid8,$4,$5)
        ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE
        SET transaction_id=excluded.transaction_id,journal_position=excluded.journal_position,
          simulation_time=greatest(member_feed_cursors.simulation_time,excluded.simulation_time)
        WHERE (excluded.transaction_id,excluded.journal_position) >
          (member_feed_cursors.transaction_id,member_feed_cursors.journal_position)
        RETURNING journal_position::text`,
        [
          worldId,
          timelineId,
          String(checkpoint.transactionId),
          String(checkpoint.journalPosition),
          String(simulationTime),
        ],
      );
      if (rows.length === 0)
        throw new AuthorizationRefusedError("summary checkpoint did not advance");
    });
  }

  async read(
    authorization: RuntimeAuthorizationContext,
    worldId: WorldId,
    timelineId: TimelineId,
  ): Promise<bigint | null> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT journal_position::text FROM clockgrove.member_feed_cursors
         WHERE tenant_id=clockgrove.runtime_tenant_id() AND world_id=$1 AND timeline_id=$2
           AND principal_id=clockgrove.runtime_principal_id()`,
        [worldId, timelineId],
      );
      const row = result.rows[0] as { journal_position: string } | undefined;
      return row ? BigInt(row.journal_position) : null;
    });
  }

  async advance(
    authorization: RuntimeAuthorizationContext,
    worldId: WorldId,
    timelineId: TimelineId,
    position: bigint,
  ): Promise<bigint> {
    if (position < 0n) throw new RangeError("negative feed cursor");
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `INSERT INTO clockgrove.member_feed_cursors
         (tenant_id,world_id,timeline_id,principal_id,transaction_id,journal_position,simulation_time)
         SELECT tenant_id,world_id,timeline_id,clockgrove.runtime_principal_id(),transaction_id,journal_position,simulation_time
         FROM clockgrove.events
         WHERE tenant_id=clockgrove.runtime_tenant_id() AND world_id=$1 AND timeline_id=$2
           AND journal_position=$3 AND privacy_class='public_scene'
           AND transaction_id < pg_snapshot_xmin(pg_current_snapshot())
           AND clockgrove.feed_cursor_owner(tenant_id,world_id,timeline_id,clockgrove.runtime_principal_id())
           AND clockgrove.summary_event_observable(tenant_id,world_id,timeline_id,space_id)
         ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE
         SET transaction_id=CASE WHEN (excluded.transaction_id,excluded.journal_position) >
               (member_feed_cursors.transaction_id,member_feed_cursors.journal_position)
             THEN excluded.transaction_id ELSE member_feed_cursors.transaction_id END,
             journal_position=CASE WHEN (excluded.transaction_id,excluded.journal_position) >
               (member_feed_cursors.transaction_id,member_feed_cursors.journal_position)
             THEN excluded.journal_position ELSE member_feed_cursors.journal_position END,
             simulation_time=CASE WHEN (excluded.transaction_id,excluded.journal_position) >
               (member_feed_cursors.transaction_id,member_feed_cursors.journal_position)
             THEN greatest(member_feed_cursors.simulation_time,excluded.simulation_time)
             ELSE member_feed_cursors.simulation_time END
         RETURNING journal_position::text`,
        [worldId, timelineId, position.toString()],
      );
      const row = result.rows[0] as { journal_position: string } | undefined;
      if (!row) throw new AuthorizationRefusedError("summary checkpoint unavailable");
      return BigInt(row.journal_position);
    });
  }
}

type GuestSceneScope = {
  readonly worldId: WorldId;
  readonly timelineId: TimelineId;
  readonly partitionId: string;
};

/**
 * A shared guest's place in one partition's scene perceptions (issue 1761): the partition sequence
 * of the public event its feed checkpoint names exactly, or null before its first read (or when the
 * checkpoint names no event of this partition). A guest reads no away summary, so its checkpoint is
 * this place alone.
 */
export function guestScenePosition(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: GuestSceneScope,
): Promise<bigint | null> {
  return withClientTransaction(client, { authorization }, async () => {
    const { rows } = await client.query(
      `SELECT e.partition_sequence::text FROM clockgrove.member_feed_cursors c
       JOIN clockgrove.events e ON e.tenant_id=c.tenant_id AND e.timeline_id=c.timeline_id
         AND e.transaction_id=c.transaction_id AND e.journal_position=c.journal_position
       WHERE c.tenant_id=clockgrove.runtime_tenant_id() AND c.world_id=$1 AND c.timeline_id=$2
         AND c.principal_id=clockgrove.runtime_principal_id() AND e.world_id=$1
         AND e.partition_id=$3 AND e.privacy_class='public_scene'`,
      [scope.worldId, scope.timelineId, scope.partitionId],
    );
    const row = rows[0] as { partition_sequence: string } | undefined;
    return row ? BigInt(row.partition_sequence) : null;
  });
}

/**
 * Moves a shared guest's place to the latest public event of the partition through `through`; a
 * checkpoint never moves back, so an earlier one stays where it is.
 */
export async function advanceGuestScenePosition(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: GuestSceneScope,
  through: bigint,
): Promise<void> {
  const latest = await withClientTransaction(client, { authorization }, async () => {
    const { rows } = await client.query(
      `SELECT transaction_id::text,journal_position::text,simulation_time::text
       FROM clockgrove.events
       WHERE tenant_id=clockgrove.runtime_tenant_id() AND world_id=$1 AND timeline_id=$2
         AND partition_id=$3 AND partition_sequence<=$4 AND privacy_class='public_scene'
       ORDER BY partition_sequence DESC LIMIT 1`,
      [scope.worldId, scope.timelineId, scope.partitionId, through.toString()],
    );
    return rows[0] as
      | { transaction_id: string; journal_position: string; simulation_time: string }
      | undefined;
  });
  if (latest === undefined) return;
  try {
    await new PostgreSqlFeedCursors(client).advanceCheckpoint(
      authorization,
      scope.worldId,
      scope.timelineId,
      {
        transactionId: BigInt(latest.transaction_id),
        journalPosition: BigInt(latest.journal_position),
      },
      BigInt(latest.simulation_time),
    );
  } catch (error) {
    // Already there (or past it): nothing to move.
    if (!(error instanceof AuthorizationRefusedError)) throw error;
  }
}
