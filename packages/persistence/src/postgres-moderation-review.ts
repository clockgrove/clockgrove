import {
  type ArtifactStore,
  type ModerationEvalLabel,
  type ModerationExchangeMessage,
  type ModerationReviewAuditEntry,
  ModerationReviewRefusedError,
  type RuntimeAuthorizationContext,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  joinsWorldCommandGroup,
  type PostgreSqlClient,
  withClientTransaction,
} from "./postgres-transaction.js";

const decoder = new TextDecoder();

function refusal(error: unknown): never {
  if ((error as { code?: unknown } | null)?.code === "CG062")
    throw new ModerationReviewRefusedError();
  throw error;
}

/**
 * Break-glass review of moderation cases (issue 270), each call under the reviewer's own
 * authorization: a member of the case's world admitting `operator_evidence` who owns the world or
 * holds `runtime:moderation-review`. Every action is audited by the database functions; any refusal
 * is the same `moderation review refused` error.
 */
export class PostgreSqlModerationReview {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly artifacts: ArtifactStore,
  ) {}

  /** Opens the reviewer's hour-long grant on an open case and answers its ID. */
  openGrant(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    caseId: string,
  ): Promise<string> {
    return this.call(authorization, "SELECT clockgrove.open_moderation_case_grant($1,$2) AS id", [
      tenantId,
      caseId,
    ]);
  }

  /**
   * The case's bounded exchange under the reviewer's unexpired grant, one audited read. The texts
   * are decrypted under the same authorization, so its ceiling must also admit `conversation`.
   * The read's audit commits before any text is answered, so the client must not be a world
   * command group's, whose later failure would roll that audit back. Once every text, the flagged
   * message's included, is decrypted, the review is confirmed and audited as `reviewed`, the
   * human review a review-gated sanction rests on; a failed or empty read confirms nothing.
   */
  async readExchange(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    caseId: string,
  ): Promise<ModerationExchangeMessage[]> {
    if (joinsWorldCommandGroup(this.client))
      throw new Error("a moderation evidence read commits its audit on its own client");
    const rows = await withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT sequence, role, message_id, content_artifact_id, flagged,
                world_id, timeline_id, partition_id, space_id
           FROM clockgrove.read_moderation_case_exchange($1,$2)`,
        [tenantId, caseId],
      );
      return result.rows as Record<string, string | number | boolean>[];
    }).catch(refusal);
    const messages: ModerationExchangeMessage[] = [];
    for (const row of rows) {
      const { bytes } = await this.artifacts.get(authorization, {
        tenantId: decodeOpaqueId(tenantId, "TenantId"),
        worldId: decodeOpaqueId(String(row.world_id), "WorldId"),
        timelineId: decodeOpaqueId(String(row.timeline_id), "TimelineId"),
        partitionId: decodeOpaqueId(String(row.partition_id), "PartitionId"),
        spaceId: decodeOpaqueId(String(row.space_id), "SpaceId"),
        artifactId: decodeOpaqueId(String(row.content_artifact_id), "ArtifactId"),
      });
      messages.push({
        sequence: Number(row.sequence),
        role: row.role as ModerationExchangeMessage["role"],
        messageId: String(row.message_id),
        text: decoder.decode(bytes),
        flagged: row.flagged === true,
      });
    }
    if (messages.some((message) => message.flagged))
      await this.call(
        authorization,
        "SELECT clockgrove.confirm_moderation_case_review($1,$2) IS NULL AS id",
        [tenantId, caseId],
      );
    return messages;
  }

  /** Asks to widen the reviewer's grant to `earlierMessages` (4 to 20); a second reviewer approves. */
  requestWidening(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    caseId: string,
    earlierMessages: number,
  ): Promise<string> {
    return this.call(
      authorization,
      "SELECT clockgrove.request_moderation_case_widening($1,$2,$3) AS id",
      [tenantId, caseId, earlierMessages],
    );
  }

  /** Approves another reviewer's pending widening in the same world. */
  async approveWidening(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    wideningId: string,
  ): Promise<true> {
    await this.call(
      authorization,
      "SELECT clockgrove.approve_moderation_case_widening($1,$2) AS id",
      [tenantId, wideningId],
    );
    return true;
  }

  /** The world's review audit, for a reviewer of that world; empty for anyone else. */
  audit(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    worldId: string,
  ): Promise<ModerationReviewAuditEntry[]> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT audit_id, world_id, case_id, principal_id, action, grant_id, widening_id, message_count,
                to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at
           FROM clockgrove.moderation_case_audit WHERE tenant_id=$1 AND world_id=$2
          ORDER BY recorded_at, audit_id`,
        [tenantId, worldId],
      );
      return result.rows.map((value) => {
        const row = value as Record<string, unknown>;
        return {
          auditId: row.audit_id,
          worldId: row.world_id,
          caseId: row.case_id,
          principalId: row.principal_id,
          action: row.action,
          grantId: row.grant_id,
          wideningId: row.widening_id,
          messageCount: row.message_count === null ? null : Number(row.message_count),
          recordedAt: row.recorded_at,
        } as ModerationReviewAuditEntry;
      });
    });
  }

  /** The world's owner turns eval labels on or off; they are off until first turned on. */
  async setEvalLabels(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    worldId: string,
    enabled: boolean,
  ): Promise<boolean> {
    return (
      (await this.call(
        authorization,
        "SELECT clockgrove.set_moderation_eval_labels($1,$2,$3) AS id",
        [tenantId, worldId, enabled],
      )) === "true"
    );
  }

  /**
   * Labels an open judgement case under the reviewer's grant while its world has eval labels on,
   * and answers the label's ID. The database takes the input hash from the stored judgement.
   */
  label(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    caseId: string,
    disposition: ModerationEvalLabel["disposition"],
    injection: boolean,
  ): Promise<string> {
    return this.call(authorization, "SELECT clockgrove.label_moderation_case($1,$2,$3,$4) AS id", [
      tenantId,
      caseId,
      disposition,
      injection,
    ]);
  }

  /** The world's eval labels, for a reviewer of that world; empty for anyone else. */
  evalLabels(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    worldId: string,
  ): Promise<ModerationEvalLabel[]> {
    return withClientTransaction(this.client, { authorization }, async () => {
      const result = await this.client.query(
        `SELECT label_id, world_id, case_id, input_sha256, disposition, injection, labelled_by,
                to_char(labelled_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS labelled_at
           FROM clockgrove.moderation_eval_labels WHERE tenant_id=$1 AND world_id=$2
          ORDER BY labelled_at, label_id`,
        [tenantId, worldId],
      );
      return result.rows.map((value) => {
        const row = value as Record<string, unknown>;
        return {
          labelId: row.label_id,
          worldId: row.world_id,
          caseId: row.case_id,
          inputSha256: row.input_sha256,
          disposition: row.disposition,
          injection: row.injection === true,
          labelledBy: row.labelled_by,
          labelledAt: row.labelled_at,
        } as ModerationEvalLabel;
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
      return String((result.rows[0] as { id: string | boolean }).id);
    }).catch(refusal);
  }
}
