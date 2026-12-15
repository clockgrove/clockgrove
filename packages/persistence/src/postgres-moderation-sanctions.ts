import {
  type ModerationSanctionEntry,
  type ModerationSanctionReason,
  ModerationSanctionRefusedError,
  type ModerationSanctionStatus,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

function refusal(error: unknown): never {
  if ((error as { code?: unknown } | null)?.code === "CG063")
    throw new ModerationSanctionRefusedError();
  throw error;
}

/**
 * The caller's own sanction as its new turn `messageId` of `sessionId` starts in the scope's world,
 * in the caller's open transaction: `suspended`, `warned` (on the first turn after the warning,
 * which the call stamps delivered on that turn, so the transaction must commit; then again on every
 * retry or duplicate of that same turn), `rate_limited` at the hour's turn limit, or null. It holds
 * the principal's sanction lock until that transaction ends, so a turn inserted in it is serialized
 * with the principal's other turn starts and sanctions in the world. A turn whose caller cannot
 * convey the warning (`conveys` false) or a proactive wake, known by its recorded activation and
 * never by its message ID alone, delivers no warning: an undelivered warning then only rate limits
 * and stays undelivered.
 */
export async function principalTurnSanction(
  client: PostgreSqlClient,
  scope: { readonly tenantId: string; readonly worldId: string },
  sessionId: string,
  messageId: string,
  conveys: boolean,
): Promise<ModerationSanctionStatus | null> {
  const result = await client.query(
    "SELECT clockgrove.principal_turn_sanction($1,$2,$3,$4,$5) AS status",
    [scope.tenantId, scope.worldId, sessionId, messageId, conveys],
  );
  return (result.rows[0] as { status: ModerationSanctionStatus | null }).status;
}

/**
 * Sanctions (issue 270), each call under the caller's own authorization: only the world's operator
 * role (its owner, admitting `operator_evidence`) applies, lifts or reads them. Any refusal is the
 * same `moderation sanction refused` error.
 */
export class PostgreSqlModerationSanctions {
  constructor(private readonly client: PostgreSqlClient) {}

  /** Applies a sanction on an open case's principal and answers its journal entry's ID. */
  apply(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    caseId: string,
    status: ModerationSanctionStatus,
    reason: ModerationSanctionReason,
    statement: string,
  ): Promise<string> {
    return this.call(
      authorization,
      "SELECT clockgrove.apply_principal_sanction($1,$2,$3,$4,$5) AS id",
      [tenantId, caseId, status, reason, statement],
    );
  }

  /** Lifts the principal's sanction in the world, journaled as `reversed`; answers its entry ID. */
  lift(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    worldId: string,
    principalId: string,
    statement: string,
  ): Promise<string> {
    return this.call(
      authorization,
      "SELECT clockgrove.lift_principal_sanction($1,$2,$3,$4) AS id",
      [tenantId, worldId, principalId, statement],
    );
  }

  /** The principal's sanction in force in the world, or null (also for anyone but its operator). */
  status(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    worldId: string,
    principalId: string,
  ): Promise<ModerationSanctionStatus | null> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT status FROM clockgrove.principal_sanctions
          WHERE tenant_id=$1 AND world_id=$2 AND principal_id=$3`,
        [tenantId, worldId, principalId],
      );
      return (result.rows[0] as { status: ModerationSanctionStatus } | undefined)?.status ?? null;
    });
  }

  /**
   * The principal's journal in the world, oldest first; empty for anyone but its operator. A
   * shredded statement reads as null, while its entry and digest stay.
   */
  journal(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    worldId: string,
    principalId: string,
  ): Promise<ModerationSanctionEntry[]> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT j.entry_id, j.world_id, j.principal_id, j.status, j.previous_status, j.reason_code,
                j.case_id, s.statement, j.statement_sha256, j.decided_by,
                to_char(j.decided_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS decided_at
           FROM clockgrove.principal_sanction_journal j
           LEFT JOIN clockgrove.principal_sanction_statements s
             ON s.tenant_id=j.tenant_id AND s.entry_id=j.entry_id
          WHERE j.tenant_id=$1 AND j.world_id=$2 AND j.principal_id=$3
          ORDER BY j.decided_at, j.entry_id`,
        [tenantId, worldId, principalId],
      );
      return result.rows.map((value) => {
        const row = value as Record<string, unknown>;
        return {
          entryId: row.entry_id,
          worldId: row.world_id,
          principalId: row.principal_id,
          status: row.status,
          previousStatus: row.previous_status,
          reasonCode: row.reason_code,
          caseId: row.case_id,
          statement: row.statement ?? null,
          statementSha256: row.statement_sha256,
          decidedBy: row.decided_by,
          decidedAt: row.decided_at,
        } as ModerationSanctionEntry;
      });
    });
  }

  private call(
    authorization: RuntimeAuthorizationContext,
    sql: string,
    values: unknown[],
  ): Promise<string> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(sql, values);
      return String((result.rows[0] as { id: string }).id);
    }).catch(refusal);
  }
}
