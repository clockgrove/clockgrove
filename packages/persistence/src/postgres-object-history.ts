import {
  actorDecodeOptions,
  BranchRefusedError,
  type ForkPartitionHead,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  JournalReadIntegrityError,
  nextInPlay,
  type PartitionScope,
  type RuntimeAuthorizationContext,
  type StoredEvent,
} from "@clockgrove/application";
import {
  type CommandId,
  decodeEventBytes,
  decodeOpaqueId,
  type EventId,
  type SpaceId,
  type TimelineId,
  type WorldId,
} from "@clockgrove/contracts";
import { PostgreSqlJournalRangeSource } from "./postgres-journal-range.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";

// Decision (issue 354): at most the newest 10,000 sequences below the head are scanned, bounding the
// work on the unique (tenant, timeline, partition, partition_sequence) index without a migration;
// that covers 40 ticks of 50 actors writing 5 events each.
const MATERIAL_SCAN_SEQUENCES = 10_000n;
// Each further page doubles, up to this cap, so a read that keeps little reaches the floor in a
// bounded number of round trips: 100, 200, 400, 800, 1,600 then 2,000-row pages, at most 9 queries
// for the 10,000-sequence window.
const MATERIAL_PAGE_CAP = 2_000;
/** PostgreSQL's largest bigint, the last simulation time a window can name. */
const MAX_BIGINT = 9_223_372_036_854_775_807n;

/** A verified, caller-authorized fork cut for one partition and this request only. */
export interface PartitionHistoryCut {
  readonly partitionId: PartitionScope["partitionId"];
  readonly parentTimelineId: TimelineId;
  readonly partitionHeads?: readonly ForkPartitionHead[];
  readonly coveredPartitionSequence: bigint;
}

/** Preserve the source envelope scope when a window spans the immutable fork point. */
function historySegments(
  authorization: RuntimeAuthorizationContext,
  scope: PartitionScope,
  from: bigint,
  to: bigint,
  cut?: PartitionHistoryCut,
) {
  const own = { authorization, scope, from, to };
  if (!cut) return [own];
  if (scope.partitionId !== cut.partitionId || scope.timelineId === cut.parentTimelineId)
    throw new BranchRefusedError("branch_base_mismatch");
  if (from > cut.coveredPartitionSequence) return [own];
  const inherited = {
    authorization: {
      ...authorization,
      // Physical previews inherit public history. A caller's wider inspector ceiling belongs
      // to its requested timeline; it cannot expose the parent's private records.
      privacyCeiling: {
        version: 1 as const,
        allowedCategories: authorization.privacyCeiling.allowedCategories.filter(
          (category) => category === "public_scene",
        ),
      },
    },
    scope: { ...scope, timelineId: cut.parentTimelineId },
    from,
    to: to < cut.coveredPartitionSequence ? to : cut.coveredPartitionSequence,
  };
  return to <= cut.coveredPartitionSequence
    ? [inherited]
    : [inherited, { ...own, from: cut.coveredPartitionSequence + 1n }];
}

/** One attempt in a player's own words. Only its author reads those. */
export interface JournalAttempt {
  readonly commandId: string;
  readonly decidedAt: string;
  readonly outcome: "accepted" | "refused";
  readonly code?: string;
  readonly rule?: string;
  readonly words: "redacted";
  readonly withheldReason: "participant_required";
}

/** The inspector bounds both directions by the same number of journal positions. */
export const JOURNAL_WINDOW = 100;

/** Bounded public windows; privacy-hidden sequence gaps are not fabricated missing events. */
export class PostgreSqlObjectHistoryReader {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly cut?: PartitionHistoryCut,
  ) {}

  /** Historical positions remain addressable on a retained archive, without opening an active scene. */
  async forkPlacement(authorization: RuntimeAuthorizationContext, scope: PartitionScope) {
    const cut = this.cut;
    if (!cut || cut.partitionId !== scope.partitionId || scope.timelineId === cut.parentTimelineId)
      throw new BranchRefusedError("branch_base_mismatch");
    return withClientTransaction(this.client, { authorization }, async () => {
      const { rows } = await this.client.query(
        `SELECT h.head_sequence::text, s.covered_head_sequence::text
          FROM clockgrove.timeline_partitions h
          JOIN clockgrove.partition_states s USING (tenant_id, world_id, timeline_id, space_id, partition_id)
          WHERE h.tenant_id = $1 AND h.timeline_id = $2 AND h.partition_id = $3`,
        [scope.tenantId, scope.timelineId, scope.partitionId],
      );
      const row = rows[0] as { head_sequence: string; covered_head_sequence: string } | undefined;
      return {
        partitionId: cut.partitionId,
        journalHead: row ? BigInt(row.head_sequence) : cut.coveredPartitionSequence,
        coveredHeadSequence: row ? BigInt(row.covered_head_sequence) : cut.coveredPartitionSequence,
      };
    });
  }

  /** Contiguous, verified windows for replay/marks. A hidden position is a gap, never skipped. */
  async readRange(
    authorization: RuntimeAuthorizationContext,
    scope: PartitionScope,
    from: bigint,
    to: bigint,
  ): Promise<StoredEvent[]> {
    const events: StoredEvent[] = [];
    for (const segment of historySegments(authorization, scope, from, to, this.cut)) {
      const reader = new JournalRangeReader(
        new PostgreSqlJournalRangeSource(this.client, segment.authorization),
        JOURNAL_EVENT_REGISTRY,
      );
      const rows = await reader.readPartition(segment.scope, {
        from: segment.from,
        to: segment.to,
      });
      // The reader has shown that nothing in play is missing below the head, which must reach the end.
      if (this.cut && (await reader.partitionHead(segment.scope)) < segment.to)
        throw new JournalReadIntegrityError("sequence-gap", "fork history ends before its cut");
      events.push(...rows);
    }
    return events;
  }

  /** Resolve only a recorded parent command whose entry is in this exact pinned partition. */
  async inheritedCommand(
    authorization: RuntimeAuthorizationContext,
    scope: PartitionScope,
    entry: { eventId: EventId } | { commandId: CommandId },
  ): Promise<CommandId | undefined> {
    const cut = this.cut;
    if (!cut || cut.coveredPartitionSequence < 1n) return undefined;
    const [segment] = historySegments(authorization, scope, 1n, cut.coveredPartitionSequence, cut);
    if (!segment) return undefined;
    return withClientTransaction(
      this.client,
      { authorization: segment.authorization },
      async () => {
        const idColumn = "eventId" in entry ? "event_id" : "command_id";
        const id = "eventId" in entry ? entry.eventId : entry.commandId;
        const { rows } = await this.client.query(
          `SELECT command_id FROM clockgrove.events
           WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3
             AND partition_sequence <= $4::bigint AND ${idColumn} = $5 LIMIT 1`,
          [scope.tenantId, segment.scope.timelineId, scope.partitionId, String(segment.to), id],
        );
        const row = rows[0] as { command_id: string } | undefined;
        return row && decodeOpaqueId(row.command_id, "CommandId");
      },
    );
  }

  /** Capture all heads in one statement so a crossing cannot enter the cut without its cause. */
  async worldHeads(
    authorization: RuntimeAuthorizationContext,
    scope: Pick<PartitionScope, "tenantId" | "timelineId"> & { worldId: WorldId },
  ) {
    return withClientTransaction(this.client, { authorization }, async () => {
      const { rows } = await this.client.query(
        `SELECT space_id, partition_id, head_sequence::text FROM clockgrove.timeline_partitions
         JOIN clockgrove.partition_states USING (tenant_id, world_id, timeline_id, partition_id, space_id)
         WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 ORDER BY partition_id`,
        [scope.tenantId, scope.worldId, scope.timelineId],
      );
      const materialized = rows.map((value) => {
        const row = value as { space_id: string; partition_id: string; head_sequence: string };
        return {
          spaceId: decodeOpaqueId(row.space_id, "SpaceId"),
          partitionId: decodeOpaqueId(row.partition_id, "PartitionId"),
          head: BigInt(row.head_sequence),
        };
      });
      const cut = this.cut;
      if (!cut) return materialized.map((place) => ({ ...place, history: this }));
      if (!cut.partitionHeads) throw new BranchRefusedError("branch_base_mismatch");
      // Lazy places have no local rows yet. Pin each inherited prefix to its own manifest head.
      const heads = new Map(materialized.map((place) => [place.partitionId, place.head]));
      return cut.partitionHeads.map(({ spaceId, partitionId, headSequence }) => {
        const coveredPartitionSequence = BigInt(headSequence);
        return {
          spaceId,
          partitionId,
          head: heads.get(partitionId) ?? coveredPartitionSequence,
          history: new PostgreSqlObjectHistoryReader(this.client, {
            parentTimelineId: cut.parentTimelineId,
            partitionId,
            coveredPartitionSequence,
          }),
        };
      });
    });
  }

  /**
   * What players tried in their own words while a window was written, newest first and one past `limit`
   * when there is more. A refused attempt has no event, so time places it: from the first readable
   * event at `from` until the one at `before`, open where either is undefined. Neighbouring windows
   * share that bound. Only this timeline's own attempts are read, and never their words.
   */
  async attempts(
    authorization: RuntimeAuthorizationContext,
    scope: PartitionScope & { readonly worldId: WorldId; readonly spaceId: SpaceId },
    window: {
      readonly from: bigint | undefined;
      readonly before: bigint | undefined;
      readonly limit: number;
    },
  ): Promise<readonly JournalAttempt[]> {
    const { rows } = await withClientTransaction(this.client, { authorization }, () =>
      this.client.query(
        `WITH bound AS (
           SELECT at.sequence, (SELECT event.recorded_at FROM clockgrove.journal_events AS event
              WHERE event.tenant_id = $1 AND event.timeline_id = $3 AND event.partition_id = $4
                AND event.partition_sequence >= at.sequence
              ORDER BY event.partition_sequence LIMIT 1) AS recorded_at
             FROM (VALUES ($6::bigint), ($7::bigint)) AS at(sequence))
         SELECT decision.command_id AS "commandId", decision.outcome, decision.reason_code AS reason,
                to_char(decision.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "decidedAt",
                receipt.result#>>'{projectionDelta,refusal,code}' AS code,
                receipt.result#>>'{projectionDelta,refusal,rule}' AS rule
           FROM clockgrove.authority_decisions AS decision
           JOIN clockgrove.command_receipts AS receipt USING (tenant_id, command_id)
          WHERE decision.tenant_id = $1 AND decision.world_id = $2 AND decision.timeline_id = $3
            AND receipt.routed_space_id = $5 AND decision.inputs ? 'referee'
            AND ($6::bigint IS NULL OR decision.decided_at >=
              coalesce((SELECT recorded_at FROM bound WHERE sequence = $6 LIMIT 1), 'infinity'))
            AND ($7::bigint IS NULL OR decision.decided_at <
              coalesce((SELECT recorded_at FROM bound WHERE sequence = $7 LIMIT 1), 'infinity'))
          ORDER BY decision.decided_at DESC, decision.command_id DESC LIMIT $8`,
        [
          scope.tenantId,
          scope.worldId,
          scope.timelineId,
          scope.partitionId,
          scope.spaceId,
          window.from ?? null,
          window.before ?? null,
          window.limit + 1,
        ],
      ),
    );
    return (
      rows as (Record<"commandId" | "outcome" | "decidedAt", string> &
        Record<"reason" | "code" | "rule", string | null>)[]
    ).map((row) => ({
      commandId: row.commandId,
      decidedAt: row.decidedAt,
      outcome: row.outcome === "allow" ? ("accepted" as const) : ("refused" as const),
      ...(row.outcome !== "allow" && { code: row.code ?? row.reason ?? "refused" }),
      ...(row.rule !== null && { rule: row.rule }),
      words: "redacted",
      withheldReason: "participant_required",
    }));
  }

  /** Distinguish an unread cause from a hidden or already consumed one under this place's ceiling. */
  async laterCauses(
    authorization: RuntimeAuthorizationContext,
    scope: PartitionScope,
    after: bigint,
    head: bigint,
    ids: readonly string[],
  ) {
    if (after >= head || ids.length === 0) return [];
    const causes: EventId[] = [];
    for (const segment of historySegments(authorization, scope, after + 1n, head, this.cut)) {
      const { rows } = await withClientTransaction(
        this.client,
        { authorization: segment.authorization },
        () =>
          this.client.query(
            `SELECT event_id FROM clockgrove.journal_events
         WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3
           AND partition_sequence >= $4 AND partition_sequence <= $5 AND event_id = ANY($6::text[])`,
            [
              scope.tenantId,
              segment.scope.timelineId,
              scope.partitionId,
              String(segment.from),
              String(segment.to),
              ids,
            ],
          ),
      );
      for (const row of rows)
        causes.push(decodeOpaqueId((row as { event_id: string }).event_id, "EventId"));
    }
    return causes;
  }

  async read(
    authorization: RuntimeAuthorizationContext,
    scope: PartitionScope,
    beforeSequence: bigint,
    afterSequence = 0n,
  ): Promise<{
    events: readonly StoredEvent[];
    /** The events an undo took back, on the timeline that each was read from. */
    takenBack: ReadonlySet<StoredEvent>;
    positions: ReadonlyMap<StoredEvent, string>;
    beforeSequence: bigint | null;
  }> {
    // Implementation work bound, not a lifetime retention policy: continue through older windows.
    const windowSize = BigInt(JOURNAL_WINDOW);
    const to = beforeSequence - 1n;
    const positions = new Map<StoredEvent, string>();
    if (to <= afterSequence)
      return { events: [], positions, takenBack: new Set(), beforeSequence: null };
    const from = to - afterSequence >= windowSize ? to - windowSize + 1n : afterSequence + 1n;
    const events: StoredEvent[] = [];
    const takenBack = new Set<StoredEvent>();
    for (const segment of historySegments(authorization, scope, from, to, this.cut)) {
      const rows = await new PostgreSqlJournalRangeSource(
        this.client,
        segment.authorization,
        "whole",
      ).readPartitionRows(segment.scope, { from: segment.from, to: segment.to });
      let previous = segment.from - 1n;
      for (const [index, bytes] of rows.eventBytes.entries()) {
        const position = rows.positions?.[index];
        if (!position) throw new TypeError("missing journal position");
        const sequence = this.sequenceOf(bytes);
        if (sequence <= previous || sequence > segment.to)
          throw new TypeError("history source returned an invalid sequence");
        previous = sequence;
        const read = await this.verify(segment.scope, bytes, sequence);
        for (const event of read) positions.set(event, position);
        events.push(...read);
        if (nextInPlay(sequence, rows.outOfPlay) !== sequence)
          for (const event of read) takenBack.add(event);
      }
    }
    return {
      events: events.reverse(),
      takenBack,
      positions,
      beforeSequence: from > 1n ? from : null,
    };
  }

  /**
   * The newest visible events of the given types that `keep` accepts, in the bounded scan below
   * `beforeSequence`, newest first. Privacy-hidden rows are absent. Rows `keep` refuses do not
   * count toward `limit`: the read continues down to the scan floor until `limit` are kept.
   */
  async readTypes(
    authorization: RuntimeAuthorizationContext,
    scope: PartitionScope,
    beforeSequence: bigint,
    eventTypes: readonly string[],
    limit: number,
    keep: (event: StoredEvent) => boolean = () => true,
  ): Promise<readonly StoredEvent[]> {
    const floor = beforeSequence - MATERIAL_SCAN_SEQUENCES;
    const lowest = floor < 1n ? 1n : floor;
    const events: StoredEvent[] = [];
    const segments = historySegments(authorization, scope, lowest, beforeSequence - 1n, this.cut);
    for (const segment of segments.reverse()) {
      if (events.length >= limit) break;
      await withClientTransaction(
        this.client,
        { authorization: segment.authorization },
        async () => {
          let cursor = segment.to + 1n;
          let page = limit;
          while (events.length < limit && cursor >= segment.from) {
            const rows = await this.client.query(
              `SELECT event_bytes FROM clockgrove.events
            WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3
              AND partition_sequence < $4::bigint AND partition_sequence >= $5::bigint
              AND event_type = ANY($6::text[])
            ORDER BY partition_sequence DESC LIMIT $7`,
              [
                segment.scope.tenantId,
                segment.scope.timelineId,
                segment.scope.partitionId,
                String(cursor),
                String(segment.from),
                [...eventTypes],
                page,
              ],
            );
            for (const row of rows.rows) {
              const bytes = this.bytesOf(row);
              const sequence = this.sequenceOf(bytes);
              if (sequence >= cursor || sequence < segment.from)
                throw new TypeError("history source returned an invalid sequence");
              cursor = sequence;
              for (const event of await this.verify(segment.scope, bytes, sequence))
                if (events.length < limit && keep(event)) events.push(event);
            }
            if (rows.rows.length < page) break;
            page = Math.min(page * 2, Math.max(MATERIAL_PAGE_CAP, limit));
          }
        },
      );
    }
    return events;
  }

  /**
   * The newest visible public events of the given types whose simulation time is in
   * [fromTime, toTime), at or below `throughSequence`, newest first by (simulation time, partition
   * sequence). Only public_scene rows are read, the rows events_partition_simulation_time_idx
   * holds; privacy-hidden rows are absent; rows `keep` refuses do not count toward `limit`.
   */
  async readWindow(
    authorization: RuntimeAuthorizationContext,
    scope: PartitionScope,
    throughSequence: bigint,
    fromTime: bigint,
    toTime: bigint,
    eventTypes: readonly string[],
    limit: number,
    keep: (event: StoredEvent) => boolean = () => true,
  ): Promise<readonly StoredEvent[]> {
    if (throughSequence < 1n || fromTime >= toTime) return [];
    const events: StoredEvent[] = [];
    // The issue 354 cost bound, counted in rows scanned across segments rather than sequences.
    let budget = Number(MATERIAL_SCAN_SEQUENCES);
    const segments = historySegments(authorization, scope, 1n, throughSequence, this.cut);
    for (const segment of segments.reverse()) {
      if (events.length >= limit || budget <= 0) break;
      await withClientTransaction(
        this.client,
        { authorization: segment.authorization },
        async () => {
          // The window's last instant, inclusive, so a day ending past PostgreSQL's bigint range
          // (the final representable day) still reads; the tuple cursor applies after a page.
          const lastTime = toTime - 1n > MAX_BIGINT ? MAX_BIGINT : toTime - 1n;
          let cursor: { time: bigint; sequence: bigint } | undefined;
          let page = limit;
          while (events.length < limit && budget > 0) {
            const ask = Math.min(page, budget);
            const rows = await this.client.query(
              `SELECT event_bytes FROM clockgrove.events
            WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3
              AND partition_sequence BETWEEN $4::bigint AND $5::bigint
              AND simulation_time >= $6::bigint AND simulation_time <= $7::bigint
              AND event_type = ANY($8::text[])
              AND privacy_class = 'public_scene'${
                cursor === undefined
                  ? ""
                  : "\n              AND (simulation_time, partition_sequence) < ($10::bigint, $11::bigint)"
              }
            ORDER BY simulation_time DESC, partition_sequence DESC LIMIT $9`,
              [
                segment.scope.tenantId,
                segment.scope.timelineId,
                segment.scope.partitionId,
                String(segment.from),
                String(segment.to),
                String(fromTime),
                String(lastTime),
                [...eventTypes],
                ask,
                ...(cursor === undefined ? [] : [String(cursor.time), String(cursor.sequence)]),
              ],
            );
            budget -= rows.rows.length;
            for (const row of rows.rows) {
              const bytes = this.bytesOf(row);
              const { partitionSequence: sequence, simulationTime: time } = this.decode(bytes);
              const descends =
                cursor === undefined
                  ? time <= lastTime
                  : time < cursor.time || (time === cursor.time && sequence < cursor.sequence);
              if (!descends || time < fromTime || sequence < segment.from || sequence > segment.to)
                throw new TypeError("history source returned an invalid sequence");
              cursor = { time, sequence };
              for (const event of await this.verify(segment.scope, bytes, sequence))
                if (events.length < limit && keep(event)) events.push(event);
            }
            if (rows.rows.length < ask) break;
            page = Math.min(page * 2, Math.max(MATERIAL_PAGE_CAP, limit));
          }
        },
      );
    }
    return events;
  }

  private bytesOf(row: unknown): Uint8Array {
    const bytes = (row as { event_bytes?: unknown }).event_bytes;
    if (!(bytes instanceof Uint8Array))
      throw new TypeError("PostgreSQL returned malformed event bytes");
    return bytes;
  }

  private decode(bytes: Uint8Array) {
    // Decode only to locate the visible singleton; verify() then checks it before any use.
    return decodeEventBytes(bytes, actorDecodeOptions(bytes));
  }

  private sequenceOf(bytes: Uint8Array): bigint {
    return this.decode(bytes).partitionSequence;
  }

  private verify(
    scope: PartitionScope,
    bytes: Uint8Array,
    sequence: bigint,
  ): Promise<readonly StoredEvent[]> {
    // JournalRangeReader verifies scope, sequence, registry and payload hash.
    return new JournalRangeReader(
      {
        readPartitionRows: async () => ({ head: sequence, eventBytes: [bytes] }),
        readStreamRows: async () => {
          throw new TypeError("history reads partition sequences");
        },
      },
      JOURNAL_EVENT_REGISTRY,
    ).readPartition(scope, { from: sequence, to: sequence });
  }
}
