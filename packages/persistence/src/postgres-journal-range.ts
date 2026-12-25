import type {
  JournalRangeRows,
  JournalRangeSource,
  PartitionScope,
  RuntimeAuthorizationContext,
  SequenceRange,
  StreamScope,
  TakenBackStretch,
} from "@clockgrove/application";

import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";

/**
 * Supplies raw event rows of one stream or partition under the transaction-local tenant and
 * privacy authorization. Rows hidden by the privacy ceiling are simply absent; the application
 * layer turns that into a sequence gap.
 */
export class PostgreSqlJournalRangeSource implements JournalRangeSource {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly authorization: RuntimeAuthorizationContext,
    /** `whole`: the record, with what an undo took back; otherwise the journal in play. */
    private readonly extent: "in-play" | "whole" = "in-play",
  ) {}

  readStreamRows(scope: StreamScope, range: SequenceRange): Promise<JournalRangeRows> {
    return this.read(
      `SELECT current_sequence::text AS head FROM clockgrove.streams
        WHERE tenant_id = $1 AND timeline_id = $2 AND stream_id = $3`,
      "stream_sequence",
      [scope.tenantId, scope.timelineId, scope.streamId],
      "stream_id",
      range,
    );
  }

  readPartitionRows(scope: PartitionScope, range: SequenceRange): Promise<JournalRangeRows> {
    return this.read(
      `SELECT head_sequence::text AS head FROM clockgrove.timeline_partitions
        WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`,
      "partition_sequence",
      [scope.tenantId, scope.timelineId, scope.partitionId],
      "partition_id",
      range,
    );
  }

  private async read(
    headSql: string,
    sequenceColumn: "stream_sequence" | "partition_sequence",
    scope: readonly [string, string, string],
    scopeColumn: "stream_id" | "partition_id",
    range: SequenceRange,
  ): Promise<JournalRangeRows> {
    const [head, rows, gone] = await withClientTransaction(
      this.client,
      { authorization: this.authorization },
      async () => [
        await this.client.query(headSql, scope),
        await this.client.query(
          `SELECT event_bytes FROM clockgrove.${this.extent === "whole" ? "journal_events" : "events"}
            WHERE tenant_id = $1 AND timeline_id = $2 AND ${scopeColumn} = $3
              AND ${sequenceColumn} >= $4::bigint
              AND ($5::bigint IS NULL OR ${sequenceColumn} <= $5::bigint)
            ORDER BY ${sequenceColumn}`,
          [...scope, String(range.from ?? 1n), range.to === undefined ? null : String(range.to)],
        ),
        scopeColumn === "partition_id"
          ? await this.client.query(TAKEN_BACK_SQL, scope)
          : // A stream's own sequences of the same stretches.
            await this.client.query(
              `SELECT (min(event.stream_sequence) - 1)::text AS after, max(event.stream_sequence)::text AS through
                 FROM clockgrove.taken_back AS gone
                 JOIN clockgrove.journal_events AS event USING (tenant_id, timeline_id, partition_id)
                WHERE gone.tenant_id = $1 AND gone.timeline_id = $2 AND event.stream_id = $3
                  AND event.partition_sequence > gone.after_sequence
                  AND event.partition_sequence <= gone.through_sequence
                GROUP BY gone.partition_id, gone.through_sequence ORDER BY min(event.stream_sequence)`,
              scope,
            ),
      ],
    );
    return {
      head: decodeHead(head.rows[0]),
      eventBytes: rows.rows.map(decodeEventBytes),
      takenBack: this.extent === "whole" ? [] : gone.rows.map(decodeStretch),
    };
  }
}

/** The stretches of a partition that are out of play, lowest first. */
export async function readTakenBack(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: PartitionScope,
): Promise<readonly TakenBackStretch[]> {
  const { rows } = await withClientTransaction(client, { authorization }, () =>
    client.query(TAKEN_BACK_SQL, [scope.tenantId, scope.timelineId, scope.partitionId]),
  );
  return rows.map(decodeStretch);
}

/** The stretches of partition `$3` that are out of play, lowest first. */
export const TAKEN_BACK_SQL = `SELECT after_sequence::text AS after, through_sequence::text AS through
  FROM clockgrove.taken_back WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3
 ORDER BY through_sequence`;

export function decodeStretch(row: unknown): TakenBackStretch {
  const { after, through } = row as { readonly after: string; readonly through: string };
  return { after: BigInt(after), through: BigInt(through) };
}

function decodeHead(row: unknown): bigint {
  if (row === undefined) return 0n;
  if (typeof row !== "object" || row === null || !("head" in row) || typeof row.head !== "string") {
    throw new TypeError("PostgreSQL returned a malformed journal head");
  }
  return BigInt(row.head);
}

function decodeEventBytes(row: unknown): Uint8Array {
  if (
    typeof row !== "object" ||
    row === null ||
    !("event_bytes" in row) ||
    !(row.event_bytes instanceof Uint8Array)
  ) {
    throw new TypeError("PostgreSQL returned malformed event bytes");
  }
  return row.event_bytes;
}
