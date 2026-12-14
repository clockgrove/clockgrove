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
   * Opens the turn's case, or returns the kind's open one. A judgement's case needs the calibrated
   * `thresholds`; injection probing returns null until the principal's probes reach the count. A
   * provider block passes `kind` and `source` `provider_block` and no thresholds.
   */
  open(
    participant: ConversationParticipant,
    fiber: TurnFiber,
    kind: ModerationCaseKind,
    source: ModerationCaseSource,
    evidence: ModerationCaseEvidence,
    thresholds?: ModerationCaseThresholds,
  ): Promise<ModerationCase | null> {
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
      return (result.rows[0] as { opened: ModerationCase | null }).opened;
    });
  }
  list(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    worldId: string,
  ): Promise<ModerationCase[]> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT case_id, world_id, kind, state, principal_id, session_id, message_id, source, evidence,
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
          source: row.source,
          evidence: row.evidence,
          openedAt: row.opened_at,
        } as ModerationCase;
      });
    });
  }
}
