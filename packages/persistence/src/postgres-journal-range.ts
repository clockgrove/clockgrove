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
import { withVisitorEvidence } from "./postgres-visitors.js";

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

  /** Public scene rows plus only the two evidence types used to reconstruct physical state. */
  async visitorPages(
    scope: { tenantId: string; worldId: string; timelineId: string },
    ranges: readonly { partitionId: string; from: bigint; to: bigint }[],
    withinSeconds: number,
  ) {
    const { client, authorization } = this;
    const events = new Map<string, Map<bigint, Uint8Array>>();
    const media = new Map<string, { words: string | null; late: boolean }>();
    const bounds = JSON.stringify(
      ranges.map(({ partitionId, from, to }) => ({
        id: partitionId,
        lo: String(from),
        hi: String(to),
      })),
    );
    const args = [scope.tenantId, scope.worldId, scope.timelineId];
    await withClientTransaction(client, { authorization }, async () => {
      const read = async (evidence: boolean) => {
        const result = await client.query(
          `SELECT partition_id,partition_sequence::text AS seq,event_bytes,event_id,
          CASE WHEN event_type='visitor.media' AND NOT EXISTS (
            SELECT FROM clockgrove.events torn WHERE torn.tenant_id=$1 AND torn.world_id=$2
              AND torn.timeline_id=$3 AND torn.event_type='visitor.use' AND torn.payload->>'use'='tear'
              AND torn.payload->>'targetId'=events.payload->>'objectId')
          THEN jsonb_build_object('words',clockgrove.brought_media_words($1,$2,$3,event_id),
              'late',recorded_at<=statement_timestamp()-make_interval(secs=>$5)) END AS media
          FROM jsonb_to_recordset($4) AS requested(id text,lo bigint,hi bigint)
          CROSS JOIN LATERAL (
            SELECT * FROM clockgrove.events
            WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
              AND partition_id=requested.id AND partition_sequence BETWEEN requested.lo AND requested.hi
          ${evidence ? "AND event_type IN ('visitor.sense','visitor.holding')" : ""}
            OFFSET 0
          ) AS events`,
          [...args, bounds, withinSeconds],
        );
        for (const row of result.rows as {
          partition_id: string;
          seq: string;
          event_bytes: Uint8Array;
          event_id: string;
          media: { words: string | null; late: boolean } | null;
        }[]) {
          if (row.media) media.set(row.event_id, row.media);
          const bySequence = events.get(row.partition_id) ?? new Map<bigint, Uint8Array>();
          bySequence.set(BigInt(row.seq), row.event_bytes);
          events.set(row.partition_id, bySequence);
        }
      };
      await read(false);
      await withVisitorEvidence(client, authorization, () => read(true));
    });
    return { events, media };
  }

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
