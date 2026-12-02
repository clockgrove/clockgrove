import type {
  IngestionDeletionInput,
  IngestionEventRecord,
  IngestionRequestRecord,
  IngestionStore,
  IngestionTransition,
  IngestionWorkflowEnvelope,
  NewIngestionRequest,
  RuntimeAuthorizationContext,
} from "@clockgrove/application";
import {
  decodeIngestionWorkflowEnvelope,
  IngestionRequestConflictError,
  IngestionRequestNotDeletableError,
  IngestionRequestNotFoundError,
  IngestionRequestRefusedError,
  IngestionSourceLimitError,
  mintAuthorityDecisionId,
  TRUSTED_ID_PREFIX,
  WORLD_INGEST_GRANT,
} from "@clockgrove/application";
import {
  type ArtifactId,
  type CommandId,
  decodeOpaqueId,
  decodePrivacyCategory,
  INGESTION_AUTHORITY_MODES,
  INGESTION_MEDIA_TYPES,
  INGESTION_REFRESH_POLICIES,
  INGESTION_REJECTION_REASONS,
  INGESTION_RETENTIONS,
  INGESTION_STATES,
  INGESTION_STEPS,
  type IngestionState,
  type PrincipalId,
  type PrivacyCategory,
} from "@clockgrove/contracts";

import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";
import { sha256Hex } from "./r2-bucket.js";

type Row = Readonly<Record<string, unknown>>;

/** The requester's authorization with the declared class added to its ceiling. */
function admitDeclaredClass(
  authorization: RuntimeAuthorizationContext,
  privacyClass: PrivacyCategory,
): RuntimeAuthorizationContext {
  const allowed = authorization.privacyCeiling.allowedCategories;
  if (allowed.includes(privacyClass)) return authorization;
  return {
    ...authorization,
    privacyCeiling: {
      ...authorization.privacyCeiling,
      allowedCategories: [...allowed, privacyClass],
    },
  };
}

const REQUEST_COLUMNS = `request_id, tenant_id, world_id, timeline_id, space_id, partition_id,
  target_space_ids, principal_id, source_sha256, media_type, byte_length, privacy_class,
  authority_mode, retention, refresh, client_request_key, state, failed_step, rejection_reason,
  artifact_id, request_hash`;

const utf8 = new TextEncoder();

/** States a source ends in; its artifact is tombstoned once no live request cites it. */
const ENDED_STATES: readonly IngestionState[] = ["superseded", "retired", "deleted"];

function text(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new TypeError(`PostgreSQL returned a malformed ${key}`);
  return value;
}

function member<T extends string>(row: Row, key: string, values: readonly T[]): T {
  const value = text(row, key);
  if (!(values as readonly string[]).includes(value))
    throw new TypeError(`PostgreSQL returned a malformed ${key}`);
  return value as T;
}

function optionalMember<T extends string>(
  row: Row,
  key: string,
  values: readonly T[],
): T | undefined {
  return row[key] === null ? undefined : member(row, key, values);
}

function integer(row: Row, key: string): number {
  const value = row[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new TypeError(`PostgreSQL returned a malformed ${key}`);
  return value;
}

function sqlState(error: unknown): unknown {
  return (error as { readonly code?: unknown } | null)?.code;
}

function decodeRequest(row: Row): IngestionRequestRecord {
  const targets = row.target_space_ids;
  if (!Array.isArray(targets) || targets.some((space) => typeof space !== "string"))
    throw new TypeError("PostgreSQL returned malformed target_space_ids");
  const failedStep = optionalMember(row, "failed_step", INGESTION_STEPS);
  const rejectionReason = optionalMember(row, "rejection_reason", INGESTION_REJECTION_REASONS);
  return {
    requestId: text(row, "request_id"),
    tenantId: decodeOpaqueId(text(row, "tenant_id"), "TenantId"),
    worldId: decodeOpaqueId(text(row, "world_id"), "WorldId"),
    timelineId: decodeOpaqueId(text(row, "timeline_id"), "TimelineId"),
    spaceId: decodeOpaqueId(text(row, "space_id"), "SpaceId"),
    partitionId: decodeOpaqueId(text(row, "partition_id"), "PartitionId"),
    targetSpaceIds: targets.map((space: string) => decodeOpaqueId(space, "SpaceId")),
    principalId: decodeOpaqueId(text(row, "principal_id"), "PrincipalId"),
    sourceSha256: text(row, "source_sha256"),
    mediaType: member(row, "media_type", INGESTION_MEDIA_TYPES),
    byteLength: integer(row, "byte_length"),
    privacyClass: decodePrivacyCategory(row.privacy_class),
    authorityMode: member(row, "authority_mode", INGESTION_AUTHORITY_MODES),
    retention: member(row, "retention", INGESTION_RETENTIONS),
    refresh: member(row, "refresh", INGESTION_REFRESH_POLICIES),
    clientRequestKey: text(row, "client_request_key"),
    state: member(row, "state", INGESTION_STATES),
    ...(failedStep === undefined ? {} : { failedStep }),
    ...(rejectionReason === undefined ? {} : { rejectionReason }),
    ...(row.artifact_id === null
      ? {}
      : { artifactId: decodeOpaqueId(text(row, "artifact_id"), "ArtifactId") }),
  };
}

function decodeEvent(row: Row): IngestionEventRecord {
  const fromState = optionalMember(row, "from_state", INGESTION_STATES);
  const step = optionalMember(row, "step", INGESTION_STEPS);
  const reason = optionalMember(row, "reason", INGESTION_REJECTION_REASONS);
  return {
    requestId: text(row, "request_id"),
    sequence: integer(row, "sequence"),
    ...(fromState === undefined ? {} : { fromState }),
    toState: member(row, "to_state", INGESTION_STATES),
    principalId: decodeOpaqueId(text(row, "principal_id"), "PrincipalId"),
    commandId: decodeOpaqueId(text(row, "command_id"), "CommandId"),
    authorityDecisionId: decodeOpaqueId(text(row, "authority_decision_id"), "AuthorityDecisionId"),
    ...(step === undefined ? {} : { step }),
    ...(reason === undefined ? {} : { reason }),
  };
}

/** The request's identity and body, in a fixed order: what `request_hash` covers. */
function canonicalBody(input: NewIngestionRequest): Uint8Array {
  return utf8.encode(
    JSON.stringify([
      "clockgrove-ingestion-body-v1",
      input.requestId,
      input.tenantId,
      input.worldId,
      input.timelineId,
      input.spaceId,
      input.targetSpaceIds,
      input.principalId,
      input.sourceSha256,
      input.mediaType,
      input.byteLength,
      input.privacyClass,
      input.authorityMode,
      input.retention,
      input.refresh,
      input.clientRequestKey,
    ]),
  );
}

function ingestionCommandId(requestId: string, toState: IngestionState): CommandId {
  return decodeOpaqueId(`${TRUSTED_ID_PREFIX}ingestion:${requestId}:${toState}`, "CommandId");
}

interface Write {
  readonly tenantId: string;
  readonly worldId: string;
  readonly timelineId: string;
  readonly spaceId: string;
  readonly requestId: string;
  readonly principalId: PrincipalId;
  readonly commandId: CommandId;
  readonly commandBytes: Uint8Array;
  readonly correlationId: string;
  readonly attribution: Readonly<Record<string, unknown>>;
  readonly inputs: Readonly<Record<string, unknown>>;
}

/**
 * IngestionStore over `clockgrove.ingestion_requests` and `clockgrove.ingestion_events` (migration
 * 0102). Each write is one transaction under the writer's authorization: an attributed receipt, its
 * allowing authority decision, the receipt committed with no events, then the request row and its
 * event, so the 0094 binding (a decision recorded by the same transaction) holds for both rows. The
 * receipt and decision are never in a subtransaction, as the binding reads the decision's xmin.
 */
export class PostgreSqlIngestionStore implements IngestionStore {
  constructor(private readonly client: PostgreSqlClient) {}

  async request(
    authorization: RuntimeAuthorizationContext,
    input: NewIngestionRequest,
  ): Promise<{ readonly record: IngestionRequestRecord; readonly created: boolean }> {
    const body = canonicalBody(input);
    const requestHash = await sha256Hex(body);
    const repeat = (row: Row | undefined) => {
      if (row === undefined || text(row, "request_hash") !== requestHash)
        throw new IngestionRequestConflictError(input.requestId);
      return { record: decodeRequest(row), created: false };
    };
    // The request is recorded at its declared class even when that class is outside the requester's
    // ceiling, so the policy step rejects it as `privacy_class_not_granted` (from the requester's
    // membership, not this session) rather than the door refusing it unrecorded. The session's
    // ceiling gains only that class, only for this write and the read of the requester's own row;
    // the decision records the requester's real ceiling.
    const writer = admitDeclaredClass(authorization, input.privacyClass);
    try {
      return await this.transaction(writer, async () => {
        const existing = await this.readRow(input.tenantId, input.requestId);
        if (existing !== undefined) return repeat(existing);
        const partition = await this.client.query(
          `SELECT partition_id FROM clockgrove.timeline_partitions
            WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND space_id = $4`,
          [input.tenantId, input.worldId, input.timelineId, input.spaceId],
        );
        const partitionRow = partition.rows[0] as Row | undefined;
        if (partitionRow === undefined) throw new IngestionRequestRefusedError(input.requestId);
        const partitionId = text(partitionRow, "partition_id");
        const commandId = ingestionCommandId(input.requestId, "requested");
        const decisionId = await this.decide({
          tenantId: input.tenantId,
          worldId: input.worldId,
          timelineId: input.timelineId,
          spaceId: input.spaceId,
          requestId: input.requestId,
          principalId: input.principalId,
          commandId,
          commandBytes: body,
          correlationId: input.correlationId,
          attribution: {
            principalId: input.principalId,
            ...(input.membershipId === undefined ? {} : { worldMembershipId: input.membershipId }),
            ...(input.personaId === undefined ? {} : { personaId: input.personaId }),
            effectiveActorId: input.principalId,
            causalRootActionId: input.requestId,
          },
          inputs: {
            principalId: input.principalId,
            ...(input.membershipId === undefined ? {} : { worldMembershipId: input.membershipId }),
            ...(input.personaId === undefined ? {} : { personaId: input.personaId }),
            roles: [],
            grants: [WORLD_INGEST_GRANT],
            privacyCeiling: authorization.privacyCeiling,
          },
        });
        // A concurrent identical request committed its receipt after the read above.
        if (decisionId === undefined)
          return repeat(await this.readRow(input.tenantId, input.requestId));
        const inserted = await this.client.query(
          `INSERT INTO clockgrove.ingestion_requests (tenant_id, world_id, timeline_id, space_id,
             partition_id, request_id, principal_id, source_sha256, media_type, byte_length,
             privacy_class, authority_mode, target_space_ids, retention, refresh, client_request_key,
             request_hash, state, staged_source, command_id, authority_decision_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::text[], $14, $15, $16, $17,
             'requested', $18, $19, $20)
           RETURNING ${REQUEST_COLUMNS}`,
          [
            input.tenantId,
            input.worldId,
            input.timelineId,
            input.spaceId,
            partitionId,
            input.requestId,
            input.principalId,
            input.sourceSha256,
            input.mediaType,
            input.byteLength,
            input.privacyClass,
            input.authorityMode,
            [...input.targetSpaceIds],
            input.retention,
            input.refresh,
            input.clientRequestKey,
            requestHash,
            input.source,
            commandId,
            decisionId,
          ],
        );
        await this.insertEvent({
          tenantId: input.tenantId,
          worldId: input.worldId,
          timelineId: input.timelineId,
          requestId: input.requestId,
          sequence: 1,
          toState: "requested",
          principalId: input.principalId,
          commandId,
          decisionId,
          privacyClass: input.privacyClass,
        });
        return { record: decodeRequest(inserted.rows[0] as Row), created: true };
      });
    } catch (error) {
      const code = sqlState(error);
      if (code === "42501") throw new IngestionRequestRefusedError(input.requestId);
      if (code === "CG030") throw new IngestionSourceLimitError(input.requestId);
      if (code !== "23505") throw error;
    }
    // A concurrent identical request committed between the read and the insert.
    return repeat(
      await this.transaction(writer, () => this.readRow(input.tenantId, input.requestId)),
    );
  }

  /**
   * Claims the sweep's next page: envelopes of at most `limit` requests no step has moved for 15
   * minutes, least recently picked first, then oldest. Not a plain read: each call stamps every
   * request it returns as picked (`clockgrove.ingestion_reconcile_picks`), so the next call, the cron
   * sweep's included, takes the requests behind them. Only `reconcileOpenIngestion` should call it.
   */
  async openRequests(limit: number): Promise<readonly IngestionWorkflowEnvelope[]> {
    return withClientTransaction(this.client, {}, async () => {
      const result = await this.client.query(
        "SELECT * FROM clockgrove.open_ingestion_requests($1)",
        [limit],
      );
      return result.rows.map((value) => {
        const row = value as Row;
        return decodeIngestionWorkflowEnvelope({
          version: 1,
          tenantId: row.tenant_id,
          worldId: row.world_id,
          timelineId: row.timeline_id,
          spaceId: row.space_id,
          requestId: row.request_id,
          privacyClass: row.privacy_class,
        });
      });
    });
  }

  async read(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
  ): Promise<IngestionRequestRecord | undefined> {
    const row = await this.transaction(authorization, () =>
      this.readRow(envelope.tenantId, envelope.requestId),
    );
    return row === undefined ? undefined : decodeRequest(row);
  }

  async stagedSource(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
  ): Promise<Uint8Array | undefined> {
    const result = await this.transaction(authorization, () =>
      this.client.query(
        `SELECT staged_source FROM clockgrove.ingestion_requests
          WHERE tenant_id = $1 AND request_id = $2
            AND state IN ('requested', 'policy_validated')`,
        [envelope.tenantId, envelope.requestId],
      ),
    );
    const bytes = (result.rows[0] as Row | undefined)?.staged_source;
    if (bytes === undefined || bytes === null) return undefined;
    if (!(bytes instanceof Uint8Array))
      throw new TypeError("PostgreSQL returned a malformed staged_source");
    // The parsed Buffer is returned as it is: a copy would hold another 20 MiB at the bound.
    return bytes;
  }

  async policyRefusal(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
  ) {
    const result = await this.transaction(authorization, () =>
      this.client.query("SELECT clockgrove.ingestion_policy_refusal($1, $2) AS reason", [
        envelope.tenantId,
        envelope.requestId,
      ]),
    );
    return optionalMember(result.rows[0] as Row, "reason", INGESTION_REJECTION_REASONS);
  }

  async transition(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
    change: IngestionTransition,
  ): Promise<boolean> {
    return this.transaction(authorization, async () => {
      const locked = await this.client.query(
        `SELECT world_id, timeline_id, space_id, privacy_class, state
           FROM clockgrove.ingestion_requests
          WHERE tenant_id = $1 AND request_id = $2
          FOR UPDATE`,
        [envelope.tenantId, envelope.requestId],
      );
      const row = locked.rows[0] as Row | undefined;
      if (row === undefined)
        throw new Error(`ingestion request ${envelope.requestId} is not readable`);
      this.inScope(envelope, row);
      if (text(row, "state") !== change.from) return false;
      const artifactId =
        change.to === "artifact_stored"
          ? change.artifactId
          : change.to === "failed" && change.artifactId !== undefined
            ? await this.storedArtifactId(envelope, change.artifactId)
            : null;
      return this.move(authorization, envelope, envelope.requestId, change.from, change.to, {
        step: change.to === "failed" ? change.step : null,
        reason: change.to === "rejected" ? change.reason : null,
        artifactId,
      });
    });
  }

  /**
   * Moves `requestId` (locked by the caller, in `from`, of the envelope's world, timeline and class)
   * to `to`: its receipt, allowing decision, row and event. False when its receipt already exists.
   */
  private async move(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
    requestId: string,
    from: IngestionState,
    to: IngestionState,
    change: {
      readonly step: string | null;
      readonly reason: string | null;
      readonly artifactId: string | null;
    },
  ): Promise<boolean> {
    const { step, reason, artifactId } = change;
    const principalId = authorization.principalId;
    const commandId = ingestionCommandId(requestId, to);
    const decisionId = await this.decide({
      tenantId: envelope.tenantId,
      worldId: envelope.worldId,
      timelineId: envelope.timelineId,
      spaceId: envelope.spaceId,
      requestId,
      principalId,
      commandId,
      commandBytes: utf8.encode(
        JSON.stringify([
          "clockgrove-ingestion-transition-v1",
          requestId,
          from,
          to,
          step,
          reason,
          artifactId,
        ]),
      ),
      correlationId: requestId,
      attribution: {
        principalId,
        effectiveActorId: principalId,
        causalRootActionId: requestId,
      },
      inputs: {
        principalId,
        roles: [],
        grants: [],
        privacyCeiling: authorization.privacyCeiling,
      },
    });
    // A prior identical transition holds the receipt; the caller's state check saw it committed.
    if (decisionId === undefined) return false;
    await this.client.query(
      `UPDATE clockgrove.ingestion_requests
          SET state = $3, failed_step = $4, rejection_reason = $5,
              artifact_id = coalesce($6, artifact_id),
              staged_source = CASE WHEN $3 = 'policy_validated' THEN staged_source END,
              command_id = $7, authority_decision_id = $8, updated_at = statement_timestamp()
        WHERE tenant_id = $1 AND request_id = $2`,
      [envelope.tenantId, requestId, to, step, reason, artifactId, commandId, decisionId],
    );
    const sequence = await this.client.query(
      `SELECT (coalesce(max(sequence), 0) + 1)::integer AS sequence
         FROM clockgrove.ingestion_events WHERE tenant_id = $1 AND request_id = $2`,
      [envelope.tenantId, requestId],
    );
    await this.insertEvent({
      tenantId: envelope.tenantId,
      worldId: envelope.worldId,
      timelineId: envelope.timelineId,
      requestId,
      sequence: integer(sequence.rows[0] as Row, "sequence"),
      fromState: from,
      toState: to,
      principalId,
      commandId,
      decisionId,
      step,
      reason,
      privacyClass: envelope.privacyClass,
    });
    return true;
  }

  async requestDeletion(
    authorization: RuntimeAuthorizationContext,
    input: IngestionDeletionInput,
  ): Promise<IngestionRequestRecord> {
    const read = async (): Promise<IngestionRequestRecord> => {
      const row = await this.readRow(input.tenantId, input.requestId);
      if (
        row === undefined ||
        text(row, "world_id") !== input.worldId ||
        text(row, "timeline_id") !== input.timelineId ||
        text(row, "space_id") !== input.spaceId ||
        text(row, "principal_id") !== input.principalId
      )
        throw new IngestionRequestNotFoundError(input.requestId);
      return decodeRequest(row);
    };
    try {
      return await this.transaction(authorization, async () => {
        const record = await read();
        const ordered = await this.client.query(
          "SELECT 1 FROM clockgrove.ingestion_deletions WHERE tenant_id = $1 AND request_id = $2",
          [input.tenantId, input.requestId],
        );
        if (ordered.rows.length > 0) return record;
        if (
          record.state !== "available" &&
          !(record.state === "failed" && record.artifactId !== undefined)
        )
          throw new IngestionRequestNotDeletableError(input.requestId, record.state);
        const commandId = decodeOpaqueId(
          `${TRUSTED_ID_PREFIX}ingestion:${input.requestId}:deletion`,
          "CommandId",
        );
        const attribution = {
          principalId: input.principalId,
          ...(input.membershipId === undefined ? {} : { worldMembershipId: input.membershipId }),
          ...(input.personaId === undefined ? {} : { personaId: input.personaId }),
        };
        const decisionId = await this.decide({
          tenantId: input.tenantId,
          worldId: input.worldId,
          timelineId: input.timelineId,
          spaceId: input.spaceId,
          requestId: input.requestId,
          principalId: input.principalId,
          commandId,
          commandBytes: utf8.encode(
            JSON.stringify(["clockgrove-ingestion-deletion-v1", input.tenantId, input.requestId]),
          ),
          correlationId: input.correlationId,
          attribution: {
            ...attribution,
            effectiveActorId: input.principalId,
            causalRootActionId: input.requestId,
          },
          inputs: {
            ...attribution,
            roles: [],
            grants: [WORLD_INGEST_GRANT],
            privacyCeiling: authorization.privacyCeiling,
          },
        });
        // A concurrent identical order committed its receipt after the read above.
        if (decisionId === undefined) return record;
        await this.client.query(
          `INSERT INTO clockgrove.ingestion_deletions (tenant_id, world_id, timeline_id, request_id,
             principal_id, privacy_class, command_id, authority_decision_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            input.tenantId,
            input.worldId,
            input.timelineId,
            input.requestId,
            input.principalId,
            record.privacyClass,
            commandId,
            decisionId,
          ],
        );
        return record;
      });
    } catch (error) {
      const code = sqlState(error);
      if (code === "42501") throw new IngestionRequestRefusedError(input.requestId);
      if (code !== "23505") throw error;
    }
    // A concurrent identical order committed between the read and the insert.
    return this.transaction(authorization, read);
  }

  async settle(authorization: RuntimeAuthorizationContext, envelope: IngestionWorkflowEnvelope) {
    return this.transaction(authorization, async () => {
      const self = await this.client.query(
        `SELECT world_id, timeline_id, space_id, privacy_class, principal_id, client_request_key,
                target_space_ids, artifact_id
           FROM clockgrove.ingestion_requests WHERE tenant_id = $1 AND request_id = $2`,
        [envelope.tenantId, envelope.requestId],
      );
      const row = self.rows[0] as Row | undefined;
      if (row === undefined)
        throw new Error(`ingestion request ${envelope.requestId} is not readable`);
      this.inScope(envelope, row);
      // Every request whose end this one's can make due, locked in one order so two settles of one
      // artifact or client key queue rather than deadlock.
      const locked = await this.client.query(
        `SELECT request_id FROM clockgrove.ingestion_requests
          WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND space_id = $4
            AND privacy_class = $5 AND state IN ('artifact_stored', 'available', 'failed')
            AND (request_id = $6 OR artifact_id = $7
              OR (principal_id = $8 AND client_request_key = $9 AND target_space_ids = $10::text[]))
          ORDER BY request_id
          FOR UPDATE`,
        [
          envelope.tenantId,
          envelope.worldId,
          envelope.timelineId,
          envelope.spaceId,
          envelope.privacyClass,
          envelope.requestId,
          row.artifact_id,
          row.principal_id,
          row.client_request_key,
          row.target_space_ids,
        ],
      );
      const due = await this.client.query(
        `SELECT request_id, state, artifact_id, clockgrove.ingestion_end_due(tenant_id, request_id) AS due
           FROM clockgrove.ingestion_requests
          WHERE tenant_id = $1 AND request_id = ANY($2::text[])
          ORDER BY request_id`,
        [envelope.tenantId, locked.rows.map((value) => text(value as Row, "request_id"))],
      );
      const artifacts = new Set<string>();
      for (const value of due.rows as Row[]) {
        const end = optionalMember(value, "due", INGESTION_STATES);
        if (end === undefined) continue;
        await this.move(
          authorization,
          envelope,
          text(value, "request_id"),
          member(value, "state", INGESTION_STATES),
          end,
          { step: null, reason: null, artifactId: null },
        );
        artifacts.add(text(value, "artifact_id"));
      }
      const after = await this.readRow(envelope.tenantId, envelope.requestId);
      const state = member(after as Row, "state", INGESTION_STATES);
      if (ENDED_STATES.includes(state)) artifacts.add(text(after as Row, "artifact_id"));
      const tombstoned: ArtifactId[] = [];
      for (const artifactId of [...artifacts].sort()) {
        const result = await this.client.query(
          "SELECT clockgrove.tombstone_ingestion_artifact($1, $2) AS status",
          [envelope.tenantId, artifactId],
        );
        if (text(result.rows[0] as Row, "status") === "tombstoned")
          tombstoned.push(decodeOpaqueId(artifactId, "ArtifactId"));
      }
      return { state, tombstoned };
    });
  }

  async currentArtifactId(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
    base: ArtifactId,
  ): Promise<ArtifactId> {
    const result = await this.transaction(authorization, () =>
      this.client.query(
        `SELECT count(*)::integer AS generations FROM clockgrove.artifact_tombstones
          WHERE tenant_id = $1 AND (artifact_id = $2 OR starts_with(artifact_id, $2 || ':'))`,
        [envelope.tenantId, base],
      ),
    );
    const generations = integer(result.rows[0] as Row, "generations");
    return generations === 0 ? base : decodeOpaqueId(`${base}:${generations + 1}`, "ArtifactId");
  }

  /** Throws unless the row is of the envelope's world, timeline, space and class. */
  private inScope(envelope: IngestionWorkflowEnvelope, row: Row): void {
    if (
      text(row, "world_id") !== envelope.worldId ||
      text(row, "timeline_id") !== envelope.timelineId ||
      text(row, "space_id") !== envelope.spaceId ||
      text(row, "privacy_class") !== envelope.privacyClass
    )
      throw new Error(`ingestion request ${envelope.requestId} is outside the envelope's scope`);
  }

  async events(
    authorization: RuntimeAuthorizationContext,
    envelope: IngestionWorkflowEnvelope,
  ): Promise<readonly IngestionEventRecord[]> {
    const result = await this.transaction(authorization, () =>
      this.client.query(
        `SELECT request_id, sequence, from_state, to_state, principal_id, command_id,
                authority_decision_id, step, reason
           FROM clockgrove.ingestion_events
          WHERE tenant_id = $1 AND request_id = $2
          ORDER BY sequence`,
        [envelope.tenantId, envelope.requestId],
      ),
    );
    return result.rows.map((row) => decodeEvent(row as Row));
  }

  /** The artifact ID when its reference row exists at the request's tenant and class, else null. */
  private async storedArtifactId(
    envelope: IngestionWorkflowEnvelope,
    artifactId: string,
  ): Promise<string | null> {
    const result = await this.client.query(
      `SELECT 1 FROM clockgrove.artifact_references
        WHERE tenant_id = $1 AND artifact_id = $2 AND privacy_class = $3`,
      [envelope.tenantId, artifactId, envelope.privacyClass],
    );
    return result.rows.length === 0 ? null : artifactId;
  }

  private async readRow(tenantId: string, requestId: string): Promise<Row | undefined> {
    const result = await this.client.query(
      `SELECT ${REQUEST_COLUMNS} FROM clockgrove.ingestion_requests
        WHERE tenant_id = $1 AND request_id = $2`,
      [tenantId, requestId],
    );
    return result.rows[0] as Row | undefined;
  }

  /**
   * Records the pending receipt, its allowing decision and the committed receipt, returning the
   * decision ID; undefined, writing nothing, when the command's receipt already exists.
   */
  private async decide(write: Write): Promise<string | undefined> {
    const decisionId = mintAuthorityDecisionId(write.commandId);
    const target = {
      version: 1,
      tenantId: write.tenantId,
      worldId: write.worldId,
      timelineId: write.timelineId,
      kind: "space",
      id: write.spaceId,
    };
    const receipt = await this.client.query(
      `INSERT INTO clockgrove.command_receipts (tenant_id, command_id, request_hash, command_bytes,
         target_address, routed_space_id, status, provenance, attribution, action_id, correlation_id,
         expected)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'pending', 'attributed', $7::jsonb, $8, $9, '{}')
       ON CONFLICT (tenant_id, command_id) DO NOTHING
       RETURNING command_id`,
      [
        write.tenantId,
        write.commandId,
        `sha256:${await sha256Hex(write.commandBytes)}`,
        write.commandBytes,
        JSON.stringify(target),
        write.spaceId,
        JSON.stringify(write.attribution),
        write.requestId,
        write.correlationId,
      ],
    );
    if (receipt.rows.length === 0) return undefined;
    await this.client.query(
      `INSERT INTO clockgrove.authority_decisions (tenant_id, authority_decision_id, command_id,
         outcome, world_id, timeline_id, action_id, attribution, inputs)
       VALUES ($1, $2, $3, 'allow', $4, $5, $6, $7::jsonb, $8::jsonb)`,
      [
        write.tenantId,
        decisionId,
        write.commandId,
        write.worldId,
        write.timelineId,
        write.requestId,
        JSON.stringify(write.attribution),
        JSON.stringify(write.inputs),
      ],
    );
    await this.client.query(
      `UPDATE clockgrove.command_receipts
          SET status = 'committed', authority_decision_id = $3, committed_at = statement_timestamp()
        WHERE tenant_id = $1 AND command_id = $2`,
      [write.tenantId, write.commandId, decisionId],
    );
    return decisionId;
  }

  private async insertEvent(event: {
    readonly tenantId: string;
    readonly worldId: string;
    readonly timelineId: string;
    readonly requestId: string;
    readonly sequence: number;
    readonly fromState?: IngestionState;
    readonly toState: IngestionState;
    readonly principalId: string;
    readonly commandId: string;
    readonly decisionId: string;
    readonly step?: string | null;
    readonly reason?: string | null;
    readonly privacyClass: string;
  }): Promise<void> {
    await this.client.query(
      `INSERT INTO clockgrove.ingestion_events (tenant_id, world_id, timeline_id, request_id,
         event_id, sequence, from_state, to_state, principal_id, command_id, authority_decision_id,
         step, reason, privacy_class)
       VALUES ($1, $2, $3, $4, $4 || ':' || $7, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        event.tenantId,
        event.worldId,
        event.timelineId,
        event.requestId,
        event.sequence,
        event.fromState ?? null,
        event.toState,
        event.principalId,
        event.commandId,
        event.decisionId,
        event.step ?? null,
        event.reason ?? null,
        event.privacyClass,
      ],
    );
  }

  private transaction<T>(
    authorization: RuntimeAuthorizationContext,
    operation: () => Promise<T>,
  ): Promise<T> {
    return withClientTransaction(this.client, { authorization }, operation);
  }
}
