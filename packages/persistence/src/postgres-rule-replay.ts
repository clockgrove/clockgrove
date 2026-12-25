import {
  actorDecodeOptions,
  computePayloadHash,
  JOURNAL_EVENT_REGISTRY,
  JournalReadIntegrityError,
  type PartitionScope,
  type PhysicalReplayEvent,
  type PhysicalReplayReader,
  type RuntimeAuthorizationContext,
  type SequenceRange,
  VISITOR_BROUGHT,
  VISITOR_COMMONS,
  VISITOR_MEDIA,
  VISITOR_MOBILITY,
  VISITOR_REFEREE,
  VISITOR_SOUND,
  VISITOR_SPEECH,
  VISITOR_USE,
  VISITOR_WITHDRAWN,
  WORLD_KERNEL_EVENT_TYPES,
} from "@clockgrove/application";
import {
  decodeEventBytes,
  decodeOpaqueId,
  decodeRuleFiringId,
  resolveEventType,
} from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

const physicalTypes = new Set([
  ...WORLD_KERNEL_EVENT_TYPES,
  VISITOR_BROUGHT,
  VISITOR_COMMONS,
  VISITOR_MOBILITY,
  VISITOR_REFEREE,
  VISITOR_USE,
  VISITOR_WITHDRAWN,
]);
const perceivedTypes = new Set([...physicalTypes, VISITOR_MEDIA, VISITOR_SOUND, VISITOR_SPEECH]);

function personaWhisper(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && "recipientPersonaId" in payload;
}

/**
 * The database redacts nonphysical entries before they cross the world system principal's boundary.
 * Rule evaluation reads `rule_replay_positions`, where visitor media, sounds and room speech stay positions.
 * Perception recovery (`words`) reads `perception_replay_positions`, which also carries them as the
 * public_scene content characters perceive; a whisper to a persona stays a position there too.
 */
export class PostgreSqlRuleReplayReader implements PhysicalReplayReader {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly authorization: RuntimeAuthorizationContext,
    private readonly worldId: string,
    private readonly words = false,
  ) {}

  async readPartition(
    scope: PartitionScope,
    range: SequenceRange = {},
  ): Promise<PhysicalReplayEvent[]> {
    const from = range.from ?? 1n;
    if (from < 1n || (range.to !== undefined && range.to < from))
      throw new RangeError("invalid physical replay range");
    return withClientTransaction(this.client, { authorization: this.authorization }, async () => {
      const result = await this.client.query(
        this.words
          ? "SELECT * FROM clockgrove.perception_replay_positions($1,$2,$3,$4,$5,$6)"
          : "SELECT * FROM clockgrove.rule_replay_positions($1,$2,$3,$4,$5,$6)",
        [
          scope.tenantId,
          this.worldId,
          scope.timelineId,
          scope.partitionId,
          String(from),
          range.to === undefined ? null : String(range.to),
        ],
      );
      const rows = result.rows as Array<{ head: string; entry: unknown }>;
      const head = BigInt(rows[0]?.head ?? "0");
      const last = range.to === undefined || range.to > head ? head : range.to;
      let expected = from;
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
          partitionSequence: expected++,
          eventId: decodeOpaqueId(p.eventId, "EventId"),
          type: p.type,
        };
        if (p.physical === undefined) {
          if (physicalTypes.has(p.type))
            throw new JournalReadIntegrityError(
              "malformed-event",
              "physical event without payload",
            );
          events.push(position);
          continue;
        }
        if (
          !(this.words ? perceivedTypes : physicalTypes).has(p.type) ||
          (p.type === VISITOR_SPEECH && personaWhisper(p.physical.payload))
        )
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
          event.privacyClass !== "public_scene" ||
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
          simulationTime: event.simulationTime,
          attribution: event.attribution,
          ...(event.ruleFiringId === undefined
            ? {}
            : { ruleFiringId: decodeRuleFiringId(event.ruleFiringId) }),
        });
      }
      if (expected <= last)
        throw new JournalReadIntegrityError("sequence-gap", `sequence ${expected} is missing`);
      return events;
    });
  }
}
