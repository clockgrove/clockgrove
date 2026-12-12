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
        `INSERT INTO clockgrove.member_feed_cursors (tenant_id,world_id,timeline_id,principal_id,journal_position)
         VALUES (clockgrove.runtime_tenant_id(),$1,$2,clockgrove.runtime_principal_id(),$3)
         ON CONFLICT (tenant_id,world_id,timeline_id,principal_id) DO UPDATE
         SET journal_position=greatest(member_feed_cursors.journal_position,excluded.journal_position)
         RETURNING journal_position::text`,
        [worldId, timelineId, position.toString()],
      );
      return BigInt((result.rows[0] as { journal_position: string }).journal_position);
    });
  }
}
