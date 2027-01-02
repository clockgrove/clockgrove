import {
  actorDecodeOptions,
  computePayloadHash,
  JOURNAL_EVENT_REGISTRY,
  JournalReadIntegrityError,
  nextInPlay,
  type PartitionScope,
  type PhysicalReplayEvent,
  type PhysicalReplayReader,
  type RuntimeAuthorizationContext,
  type SequenceRange,
  VISITOR_FACT_TYPES,
  VISITOR_HEARING,
  VISITOR_HOLDING,
  VISITOR_PERCEIVED_TYPES,
  VISITOR_REPLAYED_TYPES,
  VISITOR_SENSE,
  VISITOR_SPEECH,
  WORLD_KERNEL_EVENT_TYPES,
} from "@clockgrove/application";
import {
  decodeEventBytes,
  decodeOpaqueId,
  decodeRuleFiringId,
  resolveEventType,
} from "@clockgrove/contracts";
import { decodeStretches, PARTITION_STRETCHES } from "./postgres-journal-range.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

// What a visitor senses or holds unseen is their own evidence: `evidenceCrosses` says which is given.
const physicalTypes = new Set(
  [...WORLD_KERNEL_EVENT_TYPES, ...VISITOR_REPLAYED_TYPES, ...VISITOR_FACT_TYPES].filter(
    (type) => type !== VISITOR_SENSE && type !== VISITOR_HOLDING,
  ),
);
const perceivedTypes = new Set([...physicalTypes, ...VISITOR_PERCEIVED_TYPES]);

/**
 * Lighting a thing is a fact of the thing. What a visitor found or holds unseen is theirs alone: only
 * recovery reads it.
 */
const evidenceCrosses = (type: string, payload: unknown, recovery: boolean) => {
  if (type === VISITOR_HEARING)
    return recovery && typeof payload === "object" && payload !== null && "observers" in payload;
  if (type === VISITOR_HOLDING) return recovery;
  if (type !== VISITOR_SENSE) return false;
  const kind = (payload as { kind?: unknown } | null)?.kind;
  return kind === "light-changed" || (recovery && (kind === "discovered" || kind === "light-seen"));
};

function personaWhisper(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && "recipientPersonaId" in payload;
}

/** The database projection each reader is given. */
const PROJECTIONS = {
  rules: "rule_replay_positions",
  perceptions: "perception_replay_positions",
  recovery: "recovery_replay_positions",
} as const;

/**
 * The database redacts nonphysical entries before they cross the world system principal's boundary.
 * `rules` leaves visitor media, sounds, close looks and room speech as positions. `perceptions`, for
 * rule evaluation in a world whose characters' rules may answer what they perceive, also carries them
 * as the public_scene content characters perceive; a whisper to a persona stays a position. `recovery`
 * adds what visitors found and hold unseen, as the state it rebuilds is compared by hash: no rule
 * evaluation reads it.
 */
export class PostgreSqlRuleReplayReader implements PhysicalReplayReader {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly authorization: RuntimeAuthorizationContext,
    private readonly worldId: string,
    private readonly reads: keyof typeof PROJECTIONS = "rules",
  ) {}

  private payloadClass(type: string, payload: unknown) {
    if (evidenceCrosses(type, payload, this.reads === "recovery")) return "operator_evidence";
    if (type === VISITOR_SPEECH && personaWhisper(payload)) return undefined;
    return (this.reads === "rules" ? physicalTypes : perceivedTypes).has(type)
      ? "public_scene"
      : undefined;
  }

  /** Apply the journal projection to a committed draft before a live pass can read it. */
  carriesPayload(event: PhysicalReplayEvent): boolean {
    const expected = this.payloadClass(event.type, event.payload);
    return expected !== undefined && expected === event.privacyClass;
  }

  async partitionHead(scope: PartitionScope): Promise<bigint> {
    return withClientTransaction(
      this.client,
      { begin: "BEGIN READ ONLY", authorization: this.authorization },
      async () => {
        const { rows } = await this.client.query(
          `SELECT head_sequence::text AS head FROM clockgrove.timeline_partitions
          WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`,
          [scope.tenantId, scope.timelineId, scope.partitionId],
        );
        return BigInt((rows[0] as { head: string } | undefined)?.head ?? 0);
      },
    );
  }

  async readPartition(
    scope: PartitionScope,
    range: SequenceRange = {},
  ): Promise<PhysicalReplayEvent[]> {
    const from = range.from ?? 1n;
    if (from < 1n || (range.to !== undefined && range.to < from))
      throw new RangeError("invalid physical replay range");
    return withClientTransaction(
      this.client,
      { begin: "BEGIN READ ONLY", authorization: this.authorization },
      async () => {
        // One statement, so that the stretches are of the same moment as the events.
        const result = await this.client.query(
          `SELECT NULL AS head, NULL AS entry, ${PARTITION_STRETCHES} AS gone
         UNION ALL
         SELECT read.head, read.entry, NULL
           FROM clockgrove.${PROJECTIONS[this.reads]}($1,$4,$2,$3,$5,$6) AS read`,
          [
            scope.tenantId,
            scope.timelineId,
            scope.partitionId,
            this.worldId,
            String(from),
            range.to === undefined ? null : String(range.to),
          ],
        );
        const read = result.rows as Array<{ head: string; entry: unknown; gone: unknown }>;
        const takenBack = decodeStretches(read.find(({ gone }) => gone !== null)?.gone);
        const rows = read.filter(({ gone }) => gone === null);
        const head = BigInt(rows[0]?.head ?? "0");
        const last = range.to === undefined || range.to > head ? head : range.to;
        let expected = nextInPlay(from, takenBack);
        const events: PhysicalReplayEvent[] = [];
        for (const row of rows) {
          if (row.entry === null) continue;
          const p = row.entry as {
            partitionSequence: string;
            eventId: string;
            type: string;
            physical?: {
              schemaVersion: number;
              commandId: string;
              payload: unknown;
              payloadHash: string;
              eventBytes: string;
            };
          };
          if (BigInt(p.partitionSequence) !== expected)
            throw new JournalReadIntegrityError("sequence-gap", `expected sequence ${expected}`);
          const position = {
            partitionSequence: expected,
            eventId: decodeOpaqueId(p.eventId, "EventId"),
            type: p.type,
          };
          expected = nextInPlay(expected + 1n, takenBack);
          if (p.physical === undefined) {
            if (physicalTypes.has(p.type))
              throw new JournalReadIntegrityError(
                "malformed-event",
                "physical event without payload",
              );
            events.push(position);
            continue;
          }
          const expectedClass = this.payloadClass(p.type, p.physical.payload);
          if (expectedClass === undefined)
            throw new JournalReadIntegrityError(
              "malformed-event",
              "nonphysical payload in rule replay",
            );
          let event: ReturnType<typeof decodeEventBytes>;
          try {
            if (typeof p.physical.eventBytes !== "string")
              throw new TypeError("public physical envelope required");
            event = decodeEventBytes(
              p.physical.eventBytes,
              actorDecodeOptions(new TextEncoder().encode(p.physical.eventBytes)),
            );
          } catch (cause) {
            throw new JournalReadIntegrityError("malformed-event", p.eventId, { cause });
          }
          if (
            event.eventId !== p.eventId ||
            event.type !== p.type ||
            event.tenantId !== scope.tenantId ||
            event.worldId !== this.worldId ||
            event.timelineId !== scope.timelineId ||
            event.partitionId !== scope.partitionId ||
            event.partitionSequence !== position.partitionSequence ||
            event.privacyClass !== expectedClass ||
            event.commandId !== p.physical.commandId ||
            event.schemaVersion !== p.physical.schemaVersion ||
            event.payloadHash !== p.physical.payloadHash ||
            computePayloadHash(event.payload) !== computePayloadHash(p.physical.payload)
          )
            throw new JournalReadIntegrityError(
              "malformed-event",
              "physical envelope disagrees with projection",
            );
          resolveEventType(JOURNAL_EVENT_REGISTRY, event.type, event.schemaVersion);
          if (computePayloadHash(p.physical.payload) !== p.physical.payloadHash)
            throw new JournalReadIntegrityError("payload-hash-mismatch", p.eventId);
          events.push({
            ...position,
            commandId: decodeOpaqueId(p.physical.commandId, "CommandId"),
            payload: event.payload,
            payloadHash: event.payloadHash,
            privacyClass: event.privacyClass,
            attribution: event.attribution,
            simulationTime: event.simulationTime,
            ...(event.ruleFiringId === undefined
              ? {}
              : { ruleFiringId: decodeRuleFiringId(event.ruleFiringId) }),
          });
        }
        if (expected <= last)
          throw new JournalReadIntegrityError("sequence-gap", `sequence ${expected} is missing`);
        return events;
      },
    );
  }
}
