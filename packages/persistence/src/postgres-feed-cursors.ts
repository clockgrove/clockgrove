import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import type { TimelineId, WorldId } from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

/** One monotone read position per authenticated member and world timeline. */
export class PostgreSqlFeedCursors {
  constructor(private readonly client: PostgreSqlClient) {}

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
