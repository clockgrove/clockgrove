import {
  type ArtifactStore,
  type KeyEncryptionKeys,
  type ModerationEvalLabel,
  type ModerationExchangeMessage,
  type ModerationReviewAuditEntry,
  ModerationReviewRefusedError,
  type RuntimeAuthorizationContext,
  type WebCryptoKey,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { generateDataKey, openArtifact, sealArtifact } from "./artifact-crypto.js";
import {
  joinsWorldCommandGroup,
  type PostgreSqlClient,
  withClientTransaction,
} from "./postgres-transaction.js";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** Length-prefixed UTF-8 fields, as artifact-crypto binds its AADs. */
function aad(fields: readonly string[]): Uint8Array {
  const encoded = fields.map((field) => encoder.encode(field));
  const out = new Uint8Array(encoded.reduce((total, bytes) => total + 4 + bytes.length, 0));
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const bytes of encoded) {
    view.setUint32(offset, bytes.length);
    out.set(bytes, offset + 4);
    offset += 4 + bytes.length;
  }
  return out;
}

/** Binds a case's wrapped data key to its tenant, world, case and KEK. */
const caseKeyAad = (tenantId: string, worldId: string, caseId: string, kekId: string) =>
  aad(["clockgrove.moderation-case-key.v1", tenantId, worldId, caseId, kekId]);

/** Binds a sealed message to its case and position: moved to any other, it fails to open. */
const evidenceAad = (tenantId: string, caseId: string, row: Record<string, unknown>) =>
  aad([
    "clockgrove.moderation-case-evidence.v1",
    tenantId,
    caseId,
    String(row.sequence),
    String(row.role),
    String(row.message_id),
    String(row.flagged === true),
  ]);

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
    private readonly keyring: KeyEncryptionKeys,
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
   * human review a review-gated sanction rests on; a failed or empty read confirms nothing. The
   * first read of each message seals it under the case's own data key (wrapped by `keyring`), and
   * later reads open that sealed copy, which outlives the conversation's artifact until the case's
   * evidence is shredded (moderation-retention.ts).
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
                world_id, timeline_id, partition_id, space_id, sealed, kek_id, wrapped_key
           FROM clockgrove.read_moderation_case_exchange($1,$2)`,
        [tenantId, caseId],
      );
      return result.rows as Record<string, unknown>[];
    }).catch(refusal);
    const worldId = String(rows[0]?.world_id ?? "");
    let key: WebCryptoKey | undefined;
    const sealedRow = rows.find((row) => row.sealed instanceof Uint8Array);
    if (sealedRow !== undefined)
      key = await this.keyring.unwrap(
        String(sealedRow.kek_id),
        sealedRow.wrapped_key as Uint8Array,
        caseKeyAad(tenantId, worldId, caseId, String(sealedRow.kek_id)),
      );
    const messages: ModerationExchangeMessage[] = [];
    const unsealed: { readonly row: Record<string, unknown>; readonly bytes: Uint8Array }[] = [];
    for (const row of rows) {
      let bytes: Uint8Array;
      if (row.sealed instanceof Uint8Array && key !== undefined) {
        bytes = await openArtifact(key, evidenceAad(tenantId, caseId, row), row.sealed);
      } else {
        ({ bytes } = await this.artifacts.get(authorization, {
          tenantId: decodeOpaqueId(tenantId, "TenantId"),
          worldId: decodeOpaqueId(String(row.world_id), "WorldId"),
          timelineId: decodeOpaqueId(String(row.timeline_id), "TimelineId"),
          partitionId: decodeOpaqueId(String(row.partition_id), "PartitionId"),
          spaceId: decodeOpaqueId(String(row.space_id), "SpaceId"),
          artifactId: decodeOpaqueId(String(row.content_artifact_id), "ArtifactId"),
        }));
        unsealed.push({ row, bytes });
      }
      messages.push({
        sequence: Number(row.sequence),
        role: row.role as ModerationExchangeMessage["role"],
        messageId: String(row.message_id),
        text: decoder.decode(bytes),
        flagged: row.flagged === true,
      });
    }
    // Every message is sealed under the case's key before any text is answered.
    if (unsealed.length > 0) await this.seal(authorization, tenantId, caseId, worldId, unsealed);
    if (messages.some((message) => message.flagged))
      await this.call(
        authorization,
        "SELECT clockgrove.confirm_moderation_case_review($1,$2) IS NULL AS id",
        [tenantId, caseId],
      );
    return messages;
  }

  /**
   * Seals the messages a read showed under the case's data key, creating that key (wrapped by the
   * keyring's current KEK) when the case has none; a concurrent reader's stored key wins.
   */
  private async seal(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    caseId: string,
    worldId: string,
    unsealed: readonly { readonly row: Record<string, unknown>; readonly bytes: Uint8Array }[],
  ): Promise<void> {
    const kekId = this.keyring.currentKekId;
    const wrapped = await this.keyring.wrap(
      kekId,
      await generateDataKey(),
      caseKeyAad(tenantId, worldId, caseId, kekId),
    );
    await withClientTransaction(this.client, { authorization }, async () => {
      const stored = (
        await this.client.query(
          "SELECT kek_id, wrapped_key FROM clockgrove.moderation_case_key($1,$2,$3,$4)",
          [tenantId, caseId, kekId, wrapped],
        )
      ).rows[0] as { kek_id: string; wrapped_key: Uint8Array };
      const key = await this.keyring.unwrap(
        stored.kek_id,
        stored.wrapped_key,
        caseKeyAad(tenantId, worldId, caseId, stored.kek_id),
      );
      const envelopes = await Promise.all(
        unsealed.map(({ row, bytes }) =>
          sealArtifact(key, evidenceAad(tenantId, caseId, row), bytes),
        ),
      );
      await this.client.query(
        `SELECT clockgrove.seal_moderation_case_evidence($1,$2,$3::integer[],
           ARRAY(SELECT decode(e.hex,'hex') FROM unnest($4::text[]) WITH ORDINALITY AS e(hex, n) ORDER BY e.n))`,
        [
          tenantId,
          caseId,
          unsealed.map(({ row }) => Number(row.sequence)),
          envelopes.map((bytes) =>
            Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""),
          ),
        ],
      );
    }).catch(refusal);
  }

  /**
   * KEK rotation step 2 for moderation case keys (docs/runbooks/database.md), under the world
   * operator's authorization: rewraps every case key of the world still wrapped under `fromKekId`
   * to the keyring's current KEK, bound to the same case, and answers how many it rewrapped.
   * Idempotent: a second run finds none.
   */
  async rewrapCaseKeys(
    authorization: RuntimeAuthorizationContext,
    tenantId: string,
    worldId: string,
    fromKekId: string,
  ): Promise<number> {
    const toKekId = this.keyring.currentKekId;
    if (fromKekId === toKekId) return 0;
    return withClientTransaction(this.client, { authorization }, async () => {
      const rows = (
        await this.client.query(
          "SELECT case_id, wrapped_key FROM clockgrove.moderation_case_keys_under($1,$2,$3)",
          [tenantId, worldId, fromKekId],
        )
      ).rows as { case_id: string; wrapped_key: Uint8Array }[];
      for (const row of rows) {
        const rewrapped = await this.keyring.rewrap(
          { aad: (kekId) => caseKeyAad(tenantId, worldId, row.case_id, kekId) },
          fromKekId,
          row.wrapped_key,
          toKekId,
        );
        await this.client.query("SELECT clockgrove.rewrap_moderation_case_key($1,$2,$3,$4,$5)", [
          tenantId,
          row.case_id,
          fromKekId,
          toKekId,
          rewrapped,
        ]);
      }
      return rows.length;
    }).catch(refusal);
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
