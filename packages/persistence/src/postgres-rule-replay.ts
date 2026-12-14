import {
  computePayloadHash,
  JOURNAL_EVENT_REGISTRY,
  JournalReadIntegrityError,
  type PartitionScope,
  type PhysicalReplayEvent,
  type PhysicalReplayReader,
  type RuntimeAuthorizationContext,
  type SequenceRange,
  WORLD_KERNEL_EVENT_TYPES,
} from "@clockgrove/application";
import { decodeOpaqueId, decodeRuleFiringId, resolveEventType } from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

const physicalTypes = new Set(WORLD_KERNEL_EVENT_TYPES);

/** The database redacts nonphysical entries before they cross the rule owner's boundary. */
export class PostgreSqlRuleReplayReader implements PhysicalReplayReader {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly authorization: RuntimeAuthorizationContext,
    private readonly worldId: string,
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
        "SELECT * FROM clockgrove.rule_replay_positions($1,$2,$3,$4,$5,$6)",
        [
          scope.tenantId,
          this.worldId,
          scope.timelineId,
          scope.partitionId,
          String(from),
          range.to === undefined ? null : String(range.to),
        ],
      );
      const rows = result.rows as Array<{ head: string; position: unknown }>;
      const head = BigInt(rows[0]?.head ?? "0");
      const last = range.to === undefined || range.to > head ? head : range.to;
      let expected = from;
      const events: PhysicalReplayEvent[] = [];
      for (const row of rows) {
        if (row.position === null) continue;
        const p = row.position as {
          partitionSequence: string;
          eventId: string;
          type: string;
          physical?: {
            schemaVersion: number;
            commandId: string;
            payload: unknown;
            payloadHash: string;
            ruleFiringId?: string;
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
          events.push(position);
          continue;
        }
        if (!physicalTypes.has(p.type))
          throw new JournalReadIntegrityError(
            "malformed-event",
            "nonphysical payload in rule replay",
          );
        resolveEventType(JOURNAL_EVENT_REGISTRY, p.type, p.physical.schemaVersion);
        if (computePayloadHash(p.physical.payload) !== p.physical.payloadHash)
          throw new JournalReadIntegrityError("payload-hash-mismatch", p.eventId);
        events.push({
          ...position,
          commandId: decodeOpaqueId(p.physical.commandId, "CommandId"),
          payload: p.physical.payload,
          ...(p.physical.ruleFiringId === undefined
            ? {}
            : { ruleFiringId: decodeRuleFiringId(p.physical.ruleFiringId) }),
        });
      }
      if (expected <= last)
        throw new JournalReadIntegrityError("sequence-gap", `sequence ${expected} is missing`);
      return events;
    });
  }
}
