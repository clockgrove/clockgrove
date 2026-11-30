import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { JOURNAL_EVENT_REGISTRY, verifyCognitiveEvents } from "@clockgrove/application";
import type { CognitiveEventDraft } from "@clockgrove/contracts";

import { asWorldOwner } from "./postgres-partition-cognition.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";

export interface PerceptionCursorScope {
  tenantId: string;
  worldId: string;
  timelineId: string;
  partitionId: string;
}

/** A perception and the command that wrote the perceived event. */
export interface RecordedPerceptionRow {
  readonly commandId: string;
  readonly draft: CognitiveEventDraft;
}

function coveredSequence(rows: readonly unknown[]): bigint | undefined {
  const value = (rows[0] as Record<string, unknown> | undefined)?.covered_sequence;
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new TypeError("PostgreSQL returned a malformed covered_sequence");
  }
  return BigInt(value);
}

/**
 * The perception write path over `clockgrove.cognitive_events` and `clockgrove.perception_cursors`
 * (migration 0091). The caller is the world's system principal; the database admits each row only for
 * that principal citing an allowed decision of the same world and timeline.
 */
export class PostgreSqlPerceptionStore {
  constructor(private readonly client: PostgreSqlClient) {}

  /** The partition sequence through which perceptions are recorded; undefined with no cursor row. */
  async cursor(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
  ): Promise<bigint | undefined> {
    return withClientTransaction(this.client, { authorization }, async () =>
      asWorldOwner(this.client, authorization, async () => {
        const result = await this.client.query(
          `SELECT covered_sequence::text AS covered_sequence FROM clockgrove.perception_cursors
            WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`,
          [scope.tenantId, scope.timelineId, scope.partitionId],
        );
        return coveredSequence(result.rows);
      }),
    );
  }

  /**
   * In one transaction under the world owner's raised ceiling: locks the cursor row (inserting it at 0
   * when absent). When its `covered_sequence` is not `from`, writes nothing and answers "moved".
   * Otherwise records each perception once, at its actor's next sequence, moves the cursor to `to` and
   * answers "recorded".
   */
  async record(
    authorization: RuntimeAuthorizationContext,
    scope: PerceptionCursorScope,
    from: bigint,
    to: bigint,
    perceptions: readonly RecordedPerceptionRow[],
  ): Promise<"recorded" | "moved"> {
    if (to < from) throw new RangeError("the perception cursor does not move backward");
    verifyCognitiveEvents(
      perceptions.map((row) => row.draft),
      JOURNAL_EVENT_REGISTRY,
    );
    return withClientTransaction(this.client, { authorization }, async () =>
      asWorldOwner(this.client, authorization, async () => {
        await this.client.query(
          `INSERT INTO clockgrove.perception_cursors
             (tenant_id, world_id, timeline_id, partition_id, covered_sequence)
           VALUES ($1, $2, $3, $4, 0)
           ON CONFLICT (tenant_id, timeline_id, partition_id) DO NOTHING`,
          [scope.tenantId, scope.worldId, scope.timelineId, scope.partitionId],
        );
        const locked = await this.client.query(
          `SELECT covered_sequence::text AS covered_sequence FROM clockgrove.perception_cursors
            WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3 FOR UPDATE`,
          [scope.tenantId, scope.timelineId, scope.partitionId],
        );
        if (coveredSequence(locked.rows) !== from) return "moved";

        const lockedActors = new Set<string>();
        for (const { commandId, draft } of perceptions) {
          if (!lockedActors.has(draft.actorId)) {
            lockedActors.add(draft.actorId);
            await this.client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
              `cognitive:${scope.tenantId}:${scope.worldId}:${scope.timelineId}:${draft.actorId}`,
            ]);
          }
          // Checked first so a repeated perception takes no sequence number.
          const existing = await this.client.query(
            "SELECT 1 FROM clockgrove.cognitive_events WHERE tenant_id = $1 AND event_id = $2",
            [scope.tenantId, draft.eventId],
          );
          if (existing.rows.length > 0) continue;
          await this.client.query(
            `INSERT INTO clockgrove.cognitive_events (
               tenant_id, world_id, timeline_id, actor_id, actor_sequence, event_id, event_type,
               schema_version, simulation_time, privacy_class, payload, payload_hash, principal_id,
               command_id, authority_decision_id)
             SELECT $1, $2, $3, $4, coalesce(max(actor_sequence), 0) + 1, $5, $6, $7, $8::bigint, $9,
                    $10::jsonb, $11, $12, $13,
                    (SELECT authority_decision_id FROM clockgrove.authority_decisions
                      WHERE tenant_id = $1 AND command_id = $13)
               FROM clockgrove.cognitive_events
              WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND actor_id = $4
             ON CONFLICT (tenant_id, event_id) DO NOTHING`,
            [
              scope.tenantId,
              scope.worldId,
              scope.timelineId,
              draft.actorId,
              draft.eventId,
              draft.type,
              draft.schemaVersion,
              draft.simulationTime.toString(),
              draft.privacyClass,
              JSON.stringify(draft.payload),
              draft.payloadHash,
              authorization.principalId,
              commandId,
            ],
          );
        }
        await this.client.query(
          `UPDATE clockgrove.perception_cursors
              SET covered_sequence = $4::bigint, updated_at = DEFAULT
            WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`,
          [scope.tenantId, scope.timelineId, scope.partitionId, to.toString()],
        );
        return "recorded";
      }),
    );
  }
}
