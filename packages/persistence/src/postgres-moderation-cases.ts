import type {
  ConversationParticipant,
  ModerationCase,
  ModerationCaseEvidence,
  ModerationCaseKind,
  ModerationCaseSource,
  ModerationCaseThresholds,
  RuntimeAuthorizationContext,
  TurnFiber,
} from "@clockgrove/application";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

/**
 * Moderation cases (issue 270): opened by the turn's participant through
 * `clockgrove.open_moderation_case`, read under an `operator_evidence` ceiling.
 */
export class PostgreSqlModerationCases {
  constructor(private readonly client: PostgreSqlClient) {}
  /**
   * Opens the turn's case, or leaves the kind's open one, and answers only `true`: the participant
   * never reads a case. A judgement's case needs the calibrated `thresholds`; injection probing
   * answers null until the principal's probes reach the count. The stored evidence is rebuilt from
   * the stored judgement. A provider block passes `kind` and `source` `provider_block`; one that
   * refused the turn's own model step passes `blockTurn`, which in the same transaction marks the
   * running turn `provider_blocked` so that recovery never asks a model again.
   */
  open(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    kind: ModerationCaseKind,
    source: ModerationCaseSource,
    evidence: ModerationCaseEvidence,
    thresholds?: ModerationCaseThresholds,
    blockTurn = false,
  ): Promise<true | null> {
    return withClientTransaction(this.client, { authorization: participant }, async () => {
      const result = await this.client.query(
        "SELECT clockgrove.open_moderation_case($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) AS opened",
        [
          fiber.scope.tenantId,
          fiber.sessionId,
          fiber.messageId,
          kind,
          source,
          JSON.stringify(evidence),
          thresholds === undefined ? null : JSON.stringify(thresholds),
        ],
      );
      if (blockTurn)
        await this.client.query(
          `UPDATE clockgrove.conversation_turn_fibers SET outcome_code='provider_blocked'
            WHERE tenant_id=$1 AND session_id=$2 AND message_id=$3 AND lease_epoch=$4
              AND phase='model_running'`,
          [fiber.scope.tenantId, fiber.sessionId, fiber.messageId, fiber.leaseEpoch],
        );
      return (result.rows[0] as { opened: true | null }).opened;
    });
  }
  /**
   * Opens the `provider_block` case of a source whose graph extraction a provider refused, against
   * its submitting principal; only the world's ingestion system authority opens one.
   */
  openIngestionProviderBlock(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    requestId: string,
    policyVersion: string | null,
  ): Promise<true> {
    return withClientTransaction(this.client, { authorization }, async () => {
      await this.client.query(
        "SELECT clockgrove.open_ingestion_provider_block_case($1,$2,$3) AS opened",
        [tenantId, requestId, policyVersion],
      );
      return true as const;
    });
  }
  /** The world's cases, for a principal whose membership in that world admits operator evidence. */
  list(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    worldId: string,
  ): Promise<ModerationCase[]> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT case_id, world_id, kind, state, principal_id, session_id, message_id, request_id, source, evidence,
                to_char(opened_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS opened_at
           FROM clockgrove.moderation_cases WHERE tenant_id=$1 AND world_id=$2
          ORDER BY opened_at, case_id`,
        [tenantId, worldId],
      );
      return result.rows.map((value) => {
        const row = value as Record<string, unknown>;
        return {
          caseId: row.case_id,
          worldId: row.world_id,
          kind: row.kind,
          state: row.state,
          principalId: row.principal_id,
          sessionId: row.session_id,
          messageId: row.message_id,
          requestId: row.request_id,
          source: row.source,
          evidence: row.evidence,
          openedAt: row.opened_at,
        } as ModerationCase;
      });
    });
  }
}
