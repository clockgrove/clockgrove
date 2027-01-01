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

  readStreamRows(scope: StreamScope, range: SequenceRange): Promise<ReadRows> {
    return this.read(
      `SELECT current_sequence::text FROM clockgrove.streams
        WHERE tenant_id = $1 AND timeline_id = $2 AND stream_id = $3`,
      // A stream's own sequences of the same stretches.
      `SELECT min(event.stream_sequence) - 1 AS after_sequence, max(event.stream_sequence) AS through_sequence
         FROM clockgrove.taken_back AS gone
         JOIN clockgrove.journal_events AS event USING (tenant_id, timeline_id, partition_id)
        WHERE gone.tenant_id = $1 AND gone.timeline_id = $2 AND event.stream_id = $3
          AND event.partition_sequence > gone.after_sequence
          AND event.partition_sequence <= gone.through_sequence
        GROUP BY gone.partition_id, gone.through_sequence`,
      "stream",
      [scope.tenantId, scope.timelineId, scope.streamId],
      range,
    );
  }

  readPartitionRows(scope: PartitionScope, range: SequenceRange): Promise<ReadRows> {
    return this.read(
      `SELECT head_sequence::text FROM clockgrove.timeline_partitions
        WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`,
      `SELECT after_sequence, through_sequence FROM clockgrove.taken_back
        WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`,
      "partition",
      [scope.tenantId, scope.timelineId, scope.partitionId],
      range,
    );
  }

  /** One statement, so that the head, the stretches and the events are of the same moment. */
  private async read(
    headSql: string,
    stretchesSql: string,
    column: "stream" | "partition",
    scope: readonly [string, string, string],
    range: SequenceRange,
  ): Promise<ReadRows> {
    const { rows } = await withClientTransaction(
      this.client,
      { begin: "BEGIN READ ONLY", authorization: this.authorization },
      () =>
        this.client.query(
          `SELECT 0::bigint AS place, (${headSql}) AS head, ${stretchesJson(stretchesSql)} AS gone, NULL::bytea AS event_bytes, NULL::text AS journal_position
           UNION ALL
           SELECT ${column}_sequence, NULL, NULL, event_bytes, ${this.extent === "whole" ? "journal_position::text" : "NULL"}
             FROM clockgrove.${this.extent === "whole" ? "journal_events" : "events"}
            WHERE tenant_id = $1 AND timeline_id = $2 AND ${column}_id = $3
              AND ${column}_sequence >= $4::bigint
              AND ($5::bigint IS NULL OR ${column}_sequence <= $5::bigint)
            ORDER BY place`,
          [...scope, String(range.from ?? 1n), range.to === undefined ? null : String(range.to)],
        ),
    );
    const [first, ...events] = rows as {
      readonly head: unknown;
      readonly gone: unknown;
      readonly journal_position: string;
    }[];
    const stretches = decodeStretches(first?.gone);
    return {
      head: decodeHead(first),
      eventBytes: events.map(decodeEventBytes),
      ...(this.extent === "whole"
        ? { outOfPlay: stretches, positions: events.map((row) => row.journal_position) }
        : { takenBack: stretches }),
    };
  }
}

/** With the whole record, the stretches of it that are out of play: their events are in the rows. */
interface ReadRows extends JournalRangeRows {
  readonly positions?: readonly string[];
  readonly outOfPlay?: readonly TakenBackStretch[];
}

/** An expression for the stretches a query finds, lowest first, as `decodeStretches` reads them. */
const stretchesJson = (sql: string) =>
  `(SELECT coalesce(json_agg(json_build_object('after', after_sequence::text, 'through', through_sequence::text)
      ORDER BY through_sequence), '[]') FROM (${sql}) AS stretch)`;

/** The stretches of partition `$3` of timeline `$2` that are out of play, for a statement's own snapshot. */
export const PARTITION_STRETCHES = stretchesJson(`SELECT after_sequence, through_sequence
  FROM clockgrove.taken_back WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`);

export function decodeStretches(value: unknown): readonly TakenBackStretch[] {
  if (!Array.isArray(value)) throw new TypeError("PostgreSQL returned malformed stretches");
  return (value as { readonly after: string; readonly through: string }[]).map(
    ({ after, through }) => ({ after: BigInt(after), through: BigInt(through) }),
  );
}

/** The head; `NULL` for a stream or partition with nothing in it yet. */
function decodeHead(row: { readonly head: unknown } | undefined): bigint {
  if (row?.head === null) return 0n;
  if (typeof row?.head !== "string")
    throw new TypeError("PostgreSQL returned a malformed journal head");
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
