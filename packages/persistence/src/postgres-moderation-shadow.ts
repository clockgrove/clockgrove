import {
  type ActorReplyShadowRecord,
  type ConversationParticipant,
  type ModerationShadowObservation,
  type ModerationShadowRecord,
  moderationShadowReport,
  type TurnFiber,
} from "@clockgrove/application";
import type { BrowserScope } from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

export interface ModerationShadowReservation {
  readonly existing: boolean;
  readonly record: ModerationShadowRecord | null;
  readonly simulationTime: string;
  readonly partitionId: string;
  readonly streamId: string;
}
export class PostgreSqlModerationShadow {
  constructor(private readonly client: PostgreSqlClient) {}
  reserve(
    participant: ConversationParticipant,
    fiber: TurnFiber,
  ): Promise<ModerationShadowReservation> {
    return withClientTransaction(this.client, { authorization: participant }, async () => {
      const result = await this.client.query(
        "SELECT clockgrove.reserve_moderation_shadow($1,$2,$3) AS reservation",
        [fiber.scope.tenantId, fiber.sessionId, fiber.messageId],
      );
      return (result.rows[0] as { reservation: ModerationShadowReservation }).reservation;
    });
  }
  finish(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    record: ModerationShadowRecord,
  ): Promise<ModerationShadowRecord> {
    return withClientTransaction(this.client, { authorization: participant }, async () => {
      const result = await this.client.query(
        "SELECT clockgrove.finish_moderation_shadow($1,$2,$3,$4::jsonb) AS record",
        [fiber.scope.tenantId, fiber.sessionId, fiber.messageId, JSON.stringify(record)],
      );
      return (result.rows[0] as { record: ModerationShadowRecord }).record;
    });
  }
  report(participant: ConversationParticipant, scope: BrowserScope, actorId: string) {
    return withClientTransaction(this.client, { authorization: participant }, async () => {
      const result = await this.client.query(
        `SELECT msg.session_id, msg.message_id, q.record
        FROM (
          SELECT tenant_id,session_id,message_id,created_at FROM clockgrove.conversation_turn_fibers
          UNION ALL
          SELECT old.tenant_id,old.session_id,old.message_id,old.created_at
            FROM clockgrove.conversation_messages old
            WHERE old.role='caretaker' AND NOT EXISTS (
              SELECT 1 FROM clockgrove.conversation_turn_fibers f
                WHERE f.tenant_id=old.tenant_id AND f.session_id=old.session_id AND f.message_id=old.message_id)
        ) msg
        JOIN clockgrove.conversation_sessions sess ON sess.tenant_id=msg.tenant_id AND sess.session_id=msg.session_id
        LEFT JOIN clockgrove.moderation_shadow q ON q.tenant_id=msg.tenant_id AND q.session_id=msg.session_id AND q.message_id=msg.message_id
        WHERE sess.tenant_id=$1 AND sess.world_id=$2 AND sess.timeline_id=$3 AND sess.space_id=$4 AND sess.actor_id=$5
          AND sess.state<>'deleted' AND NOT EXISTS (
            SELECT 1 FROM clockgrove.actor_activations a
            WHERE a.tenant_id=msg.tenant_id AND a.world_id=sess.world_id AND a.timeline_id=sess.timeline_id
              AND a.actor_id=sess.actor_id AND a.session_id=msg.session_id AND a.message_id=msg.message_id
              AND a.principal_id=clockgrove.runtime_principal_id())
        ORDER BY msg.created_at,msg.session_id,msg.message_id`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId, actorId],
      );
      const observations: ModerationShadowObservation[] = result.rows.map((value) => {
        const row = value as {
          session_id: string;
          message_id: string;
          record: ModerationShadowRecord | null;
        };
        return { sessionId: row.session_id, messageId: row.message_id, record: row.record };
      });
      return moderationShadowReport(observations);
    });
  }
}

/**
 * The actor-reply shadow's durable record (issue 329, 0087): one contentless record per judged
 * reply, written as the turn's participant, whose commit writes that model call's usage event.
 */
export class PostgreSqlActorReplyShadow {
  constructor(private readonly client: PostgreSqlClient) {}
  record(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    record: ActorReplyShadowRecord,
  ): Promise<void> {
    return withClientTransaction(this.client, { authorization: participant }, async () => {
      await this.client.query("SELECT clockgrove.record_actor_reply_shadow($1,$2,$3,$4::jsonb)", [
        fiber.scope.tenantId,
        fiber.sessionId,
        fiber.messageId,
        JSON.stringify(record),
      ]);
    });
  }
}

/** A turn's recall decision as its usage records it: contentless (issue 1753). */
export interface MemoryRecallUsageRecord {
  readonly schemaVersion: 1;
  readonly callId: string;
  readonly model: string | null;
  readonly status: "completed" | "failed";
  readonly code: string | null;
  readonly usage: {
    readonly calls: 0 | 1;
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
  };
}

/**
 * A turn's recall decision's durable record (issue 1753): one per turn that asked, under its own run, written as the
 * turn's participant, whose commit writes that call's `memory_recall` usage event and frees its
 * reservation, so later admissions count it.
 */
export class PostgreSqlMemoryRecallUsage {
  constructor(private readonly client: PostgreSqlClient) {}
  record(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    runId: string,
    record: MemoryRecallUsageRecord,
  ): Promise<void> {
    return withClientTransaction(this.client, { authorization: participant }, async () => {
      await this.client.query("SELECT clockgrove.record_memory_recall($1,$2,$3,$4,$5::jsonb)", [
        fiber.scope.tenantId,
        fiber.sessionId,
        fiber.messageId,
        runId,
        JSON.stringify(record),
      ]);
    });
  }
}
