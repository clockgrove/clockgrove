import {
  type ConversationParticipant,
  canonicalBytes,
  type TurnFiber,
  type TurnInput,
  type WakeTriageEvidence,
  type WakeTriageInputSnapshot,
  type WakeTriageObservation,
  type WakeTriagePolicy,
  type WakeTriageRecord,
  type WakeTriageRoutine,
  wakeTriageMaterial,
  wakeTriageReport,
} from "@clockgrove/application";
import type { BrowserScope, DeclaredWakeRoutine } from "@clockgrove/contracts";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

import { sha256Hex } from "./r2-bucket.js";

type Row = Record<string, unknown>;
export interface WakeTriageReservation {
  readonly existing: boolean;
  readonly record?: WakeTriageRecord | null;
  readonly inputSnapshot?: WakeTriageInputSnapshot | null;
  readonly reserved?: boolean;
  readonly simulationTime?: string;
  readonly reason?: string;
  readonly partitionId?: string;
  readonly streamId?: string;
  /** The activations that caused the wake, leader first (issue 259). */
  readonly wakes?: readonly WakeTriageEvidence[];
  /** The actor's compiled routines that apply to the woken configuration (issue 259). */
  readonly routines?: readonly WakeTriageRoutine[];
}
export class PostgreSqlWakeTriage {
  constructor(private readonly client: PostgreSqlClient) {}
  async declaredSources(participant: ConversationParticipant, fiber: TurnFiber) {
    return withClientTransaction(
      this.client,
      { authorization: participant, begin: "BEGIN READ ONLY" },
      async () => {
        const rows = await this.client.query(
          'SELECT document_id AS "documentId",path,version,source_hash AS "sourceHash",content FROM clockgrove.wake_declared_skill_sources($1,$2,$3)',
          [fiber.scope.tenantId, fiber.sessionId, fiber.messageId],
        );
        return rows.rows as (DeclaredWakeRoutine["source"] & { content: string })[];
      },
    );
  }
  async reserve(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    policy: WakeTriagePolicy,
    dayLengthMs: bigint,
    wallDay: string,
    turn?: Pick<TurnInput, "input" | "prompt">,
    declaredRoutine?: DeclaredWakeRoutine,
  ): Promise<WakeTriageReservation> {
    const turnTextHash =
      turn === undefined
        ? null
        : await sha256Hex(
            canonicalBytes([
              "wake-triage-turn-v1",
              fiber.scope.tenantId,
              fiber.scope.worldId,
              fiber.scope.timelineId,
              fiber.actorId,
              turn.input,
              turn.prompt,
            ]),
          );
    return withClientTransaction(this.client, { authorization: participant }, async () => {
      const result = await this.client.query(
        "SELECT clockgrove.reserve_wake_triage($1,$2,$3,$4,$5,$6,$7::date,$8,$9::jsonb) AS reservation",
        [
          fiber.scope.tenantId,
          fiber.sessionId,
          fiber.messageId,
          policy.maxCostMicrousd,
          policy.dailyBudgetMicrousd,
          dayLengthMs.toString(),
          wallDay,
          turnTextHash,
          declaredRoutine ? JSON.stringify(declaredRoutine) : null,
        ],
      );
      return (result.rows[0] as Row).reservation as WakeTriageReservation;
    });
  }
  finish(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    record: WakeTriageRecord,
  ): Promise<void> {
    return withClientTransaction(this.client, { authorization: participant }, async () => {
      await this.client.query("SELECT clockgrove.finish_wake_triage($1,$2,$3,$4::jsonb)", [
        fiber.scope.tenantId,
        fiber.sessionId,
        fiber.messageId,
        JSON.stringify(record),
      ]);
    });
  }
  report(participant: ConversationParticipant, scope: BrowserScope) {
    return withClientTransaction(this.client, { authorization: participant }, async () => {
      const result = await this.client.query(
        `SELECT clockgrove.read_wake_triage_report($1,$2,$3,$4) AS observation`,
        [scope.tenantId, scope.worldId, scope.timelineId, scope.spaceId],
      );
      const rows = result.rows.map((row) => (row as Row).observation as Row);
      const observations: WakeTriageObservation[] = rows.flatMap((row) => {
        if (row.record === null) return [];
        const decision = row.record as WakeTriageRecord;
        const proposedCommand = row.proposedCommand === true;
        const outputMessage = row.outputMessage === true;
        const deliveredMessage = row.deliveredMessage === true;
        const documentChanged = row.documentChanged === true;
        const replyToPerson = outputMessage && decision.reason === "direct_message";
        const facts = { proposedCommand, deliveredMessage, documentChanged, replyToPerson };
        return [
          {
            decision,
            truth: {
              disposition: String(row.phase),
              proposedCommand,
              deliveredMessage,
              documentChanged,
              outputMessage,
              replyToPerson,
              material: wakeTriageMaterial(facts),
              costMicrousd: row.costMicrousd === null ? null : Number(row.costMicrousd),
            },
          },
        ];
      });
      return {
        ...wakeTriageReport(observations),
        interrupted: rows.filter((row) => row.record === null).length,
      };
    });
  }
}
