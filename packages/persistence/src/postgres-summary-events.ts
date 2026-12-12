import {
  actorDecodeOptions,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  type RuntimeAuthorizationContext,
  type StoredEvent,
} from "@clockgrove/application";
import {
  decodeEventBytes,
  decodeOpaqueId,
  type SpaceId,
  type TimelineId,
  type WorldId,
} from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

/** Internal checkpoint; never expose transaction IDs or global positions in a public response. */
export interface SummaryEventCheckpoint {
  readonly transactionId: bigint;
  readonly journalPosition: bigint;
}

/** Observable world-wide, public, settled journal pages. Branches read only their own timeline's events. */
export class PostgreSqlSummaryEvents {
  constructor(private readonly client: PostgreSqlClient) {}

  /** Revalidate all response scopes in one authority snapshot before delivery or acknowledgement. */
  async observable(
    authorization: RuntimeAuthorizationContext,
    worldId: WorldId,
    timelineId: TimelineId,
    spaceIds: readonly SpaceId[],
  ): Promise<boolean> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const { rows } = await this.client.query(
        `SELECT clockgrove.feed_cursor_owner(clockgrove.runtime_tenant_id(),$1,$2,clockgrove.runtime_principal_id())
          AND coalesce(bool_and(clockgrove.summary_event_observable(clockgrove.runtime_tenant_id(),$1,$2,s)),false) AS observable
         FROM unnest($3::text[]) AS scopes(s)`,
        [worldId, timelineId, spaceIds],
      );
      return (rows[0] as { observable: boolean }).observable;
    });
  }

  async head(
    authorization: RuntimeAuthorizationContext,
    worldId: WorldId,
    timelineId: TimelineId,
  ): Promise<SummaryEventCheckpoint | null> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const { rows } = await this.client.query(
        `WITH scopes AS MATERIALIZED (
          SELECT space_id FROM clockgrove.summary_observable_spaces(clockgrove.runtime_tenant_id(),$1,$2)
        )
        SELECT candidate.transaction_id::text,candidate.journal_position::text FROM scopes
        CROSS JOIN LATERAL (
          SELECT transaction_id,journal_position FROM clockgrove.events
          WHERE tenant_id=clockgrove.runtime_tenant_id() AND world_id=$1 AND timeline_id=$2
            AND space_id=scopes.space_id AND privacy_class='public_scene'
            AND transaction_id < pg_snapshot_xmin(pg_current_snapshot())
          ORDER BY transaction_id DESC,journal_position DESC LIMIT 1
        ) candidate
        ORDER BY candidate.transaction_id DESC,candidate.journal_position DESC LIMIT 1`,
        [worldId, timelineId],
      );
      const row = rows[0] as { transaction_id: string; journal_position: string } | undefined;
      return row
        ? {
            transactionId: BigInt(row.transaction_id),
            journalPosition: BigInt(row.journal_position),
          }
        : null;
    });
  }

  /** Resolve an opaque continuation directly, without reading preceding journal pages. */
  async checkpointForEvent(
    authorization: RuntimeAuthorizationContext,
    worldId: WorldId,
    timelineId: TimelineId,
    eventId: string,
  ): Promise<
    (SummaryEventCheckpoint & { readonly simulationTime: bigint; readonly spaceId: SpaceId }) | null
  > {
    return withClientTransaction(this.client, { authorization }, async () => {
      const { rows } = await this.client.query(
        `SELECT transaction_id::text,journal_position::text,simulation_time::text,space_id
         FROM clockgrove.events
         WHERE tenant_id=clockgrove.runtime_tenant_id() AND event_id=$3
           AND world_id=$1 AND timeline_id=$2 AND privacy_class='public_scene'
           AND transaction_id < pg_snapshot_xmin(pg_current_snapshot())
           AND clockgrove.feed_cursor_owner(tenant_id,world_id,timeline_id,clockgrove.runtime_principal_id())
           AND clockgrove.summary_event_observable(tenant_id,world_id,timeline_id,space_id)`,
        [worldId, timelineId, eventId],
      );
      const row = rows[0] as
        | {
            transaction_id: string;
            journal_position: string;
            simulation_time: string;
            space_id: string;
          }
        | undefined;
      return row
        ? {
            transactionId: BigInt(row.transaction_id),
            journalPosition: BigInt(row.journal_position),
            simulationTime: BigInt(row.simulation_time),
            spaceId: decodeOpaqueId(row.space_id, "SpaceId"),
          }
        : null;
    });
  }

  async read(
    authorization: RuntimeAuthorizationContext,
    worldId: WorldId,
    timelineId: TimelineId,
    after: SummaryEventCheckpoint = { transactionId: 0n, journalPosition: 0n },
    through?: SummaryEventCheckpoint,
  ): Promise<
    readonly {
      readonly event: StoredEvent;
      readonly spaceId: SpaceId;
      readonly checkpoint: SummaryEventCheckpoint;
    }[]
  > {
    if (after.transactionId < 0n || after.journalPosition < 0n)
      throw new RangeError("negative summary checkpoint");
    return withClientTransaction(this.client, { authorization }, async () => {
      // Like activation subscriptions, consume only transactions older than snapshot xmin.
      // A later commit with an earlier allocated journal position cannot fall behind this cursor.
      // The 100-row work bound follows ObjectHistoryReader.read; one request consumes one page.
      const { rows } = await this.client.query(
        `WITH scopes AS MATERIALIZED (
           SELECT space_id FROM clockgrove.summary_observable_spaces(clockgrove.runtime_tenant_id(),$1,$2)
         )
         SELECT candidate.event_bytes,candidate.space_id,candidate.transaction_id::text,candidate.journal_position::text
         FROM scopes CROSS JOIN LATERAL (
           SELECT event_bytes,space_id,transaction_id,journal_position FROM clockgrove.events
           WHERE tenant_id=clockgrove.runtime_tenant_id() AND world_id=$1 AND timeline_id=$2
             AND space_id=scopes.space_id AND privacy_class='public_scene'
             AND transaction_id < pg_snapshot_xmin(pg_current_snapshot())
             AND (transaction_id,journal_position) > ($3::xid8,$4::bigint)
             AND ($5::xid8 IS NULL OR (transaction_id,journal_position) <= ($5::xid8,$6::bigint))
           ORDER BY transaction_id,journal_position LIMIT 100
         ) candidate
         ORDER BY candidate.transaction_id,candidate.journal_position LIMIT 100`,
        [
          worldId,
          timelineId,
          String(after.transactionId),
          String(after.journalPosition),
          through ? String(through.transactionId) : null,
          through ? String(through.journalPosition) : null,
        ],
      );
      return Promise.all(
        rows.map(async (raw) => {
          const row = raw as {
            event_bytes: Uint8Array;
            space_id: string;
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
            spaceId: decodeOpaqueId(row.space_id, "SpaceId"),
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
