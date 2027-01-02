import {
  type ModerationLegalHoldReason,
  ModerationRetentionRefusedError,
  type ModerationRetentionSweep,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";

function refusal(error: unknown): never {
  if ((error as { code?: unknown } | null)?.code === "CG064")
    throw new ModerationRetentionRefusedError();
  throw error;
}

/**
 * Retention of moderation records (issue 270): dismissal and legal holds under the world
 * operator's own authorization (its owner, admitting `operator_evidence`), and the scheduled sweep,
 * which needs none. Any refusal is the same `moderation retention refused` error.
 */
export class PostgreSqlModerationRetention {
  constructor(private readonly client: PostgreSqlClient) {}

  /**
   * Dismisses an open case on which no sanction rests: it closes and its evidence is shredded,
   * unless a legal hold is in force, when the sweep shreds it once the hold ends.
   */
  async dismiss(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    caseId: string,
  ): Promise<true> {
    await this.call(authorization, "SELECT clockgrove.dismiss_moderation_case($1,$2) AS id", [
      tenantId,
      caseId,
    ]);
    return true;
  }

  /** Holds a case until `heldUntil` (ISO 8601, 1 day to 3 years ahead); answers the hold's ID. */
  placeHold(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    caseId: string,
    reason: ModerationLegalHoldReason,
    heldUntil: string,
  ): Promise<string> {
    return this.call(
      authorization,
      "SELECT clockgrove.place_moderation_legal_hold($1,$2,$3,$4::timestamptz) AS id",
      [tenantId, caseId, reason, heldUntil],
    );
  }

  /** Releases a hold that is not yet released. */
  async releaseHold(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    holdId: string,
  ): Promise<true> {
    await this.call(authorization, "SELECT clockgrove.release_moderation_legal_hold($1,$2) AS id", [
      tenantId,
      holdId,
    ]);
    return true;
  }

  /** One run of the sweep on the database clock: at most 100 cases and 100 principals. */
  async sweep(): Promise<ModerationRetentionSweep> {
    const result = await this.client.query(
      "SELECT clockgrove.retire_moderation_records() AS result",
    );
    const { shredded, retired } = (result.rows[0] as { result: ModerationRetentionSweep }).result;
    return { shredded: Number(shredded), retired: Number(retired) };
  }

  private call(
    authorization: RuntimeAuthorizationContext,
    sql: string,
    values: unknown[],
  ): Promise<string> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(sql, values);
      return String((result.rows[0] as { id: string | boolean }).id);
    }).catch(refusal);
  }
}
