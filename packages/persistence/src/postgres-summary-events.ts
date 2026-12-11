import {
  actorDecodeOptions,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  type RuntimeAuthorizationContext,
  type StoredEvent,
} from "@clockgrove/application";
import { decodeEventBytes, type TimelineId, type WorldId } from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

/** Internal checkpoint; never expose transaction IDs or global positions in a public response. */
export interface SummaryEventCheckpoint {
  readonly transactionId: bigint;
  readonly journalPosition: bigint;
}

/** World-wide, public, settled journal pages. Branches read only their own timeline's events. */
export class PostgreSqlSummaryEvents {
  constructor(private readonly client: PostgreSqlClient) {}

  async read(
    authorization: RuntimeAuthorizationContext,
    worldId: WorldId,
    timelineId: TimelineId,
    after: SummaryEventCheckpoint = { transactionId: 0n, journalPosition: 0n },
  ): Promise<
    readonly { readonly event: StoredEvent; readonly checkpoint: SummaryEventCheckpoint }[]
  > {
    if (after.transactionId < 0n || after.journalPosition < 0n)
      throw new RangeError("negative summary checkpoint");
    return withClientTransaction(this.client, { authorization }, async () => {
      // Like activation subscriptions, consume only transactions older than snapshot xmin.
      // A later commit with an earlier allocated journal position cannot fall behind this cursor.
      // The 100-row work bound follows ObjectHistoryReader.read; callers continue until empty.
      const { rows } = await this.client.query(
        `SELECT event_bytes, transaction_id::text, journal_position::text
         FROM clockgrove.events
         WHERE tenant_id=clockgrove.runtime_tenant_id() AND world_id=$1 AND timeline_id=$2
           AND privacy_class='public_scene'
           AND clockgrove.feed_cursor_owner(tenant_id,world_id,timeline_id,clockgrove.runtime_principal_id())
           AND transaction_id < pg_snapshot_xmin(pg_current_snapshot())
           AND (transaction_id,journal_position) > ($3::xid8,$4::bigint)
         ORDER BY transaction_id,journal_position LIMIT 100`,
        [worldId, timelineId, String(after.transactionId), String(after.journalPosition)],
      );
      return Promise.all(
        rows.map(async (raw) => {
          const row = raw as {
            event_bytes: Uint8Array;
            transaction_id: string;
            journal_position: string;
          };
          const decoded = decodeEventBytes(row.event_bytes, actorDecodeOptions(row.event_bytes));
          const sequence = decoded.partitionSequence;
          const [event] = await new JournalRangeReader(
            {
              readPartitionRows: async () => ({ head: sequence, eventBytes: [row.event_bytes] }),
              readStreamRows: async () => {
                throw new TypeError("summary reads partitions");
              },
            },
            JOURNAL_EVENT_REGISTRY,
          ).readPartition(
            {
              tenantId: authorization.tenantId,
              timelineId,
              partitionId: decoded.partitionId,
            },
            { from: sequence, to: sequence },
          );
          if (!event) throw new TypeError("missing summary event");
          return {
            event,
            checkpoint: {
              transactionId: BigInt(row.transaction_id),
              journalPosition: BigInt(row.journal_position),
            },
          };
        }),
      );
    });
  }
}
