import type {
  EncodedPartitionCognition,
  RuntimeAuthorizationContext,
} from "@clockgrove/application";

import type { PostgreSqlClient } from "./postgres-transaction.js";

type Row = Readonly<Record<string, unknown>>;

/** The partition a cognition record belongs to. */
export interface PartitionCognitionKey {
  readonly tenantId: string;
  readonly timelineId: string;
  readonly partitionId: string;
}

function decodeRecord(value: unknown): EncodedPartitionCognition {
  const row = value as Row;
  const { document, document_version: documentVersion, cognition_hash: cognitionHash } = row;
  if (
    !Array.isArray(document) ||
    typeof documentVersion !== "number" ||
    typeof cognitionHash !== "string"
  )
    throw new TypeError("PostgreSQL returned a malformed cognition record");
  return { documentVersion, document, cognitionHash };
}

/**
 * The partition's private cognition record (`clockgrove.partition_cognition`, migration 0089), read
 * in the caller's open transaction under its installed ceiling: `undefined` when the partition holds
 * none or the ceiling lacks `private_cognition` (row-level security decides).
 */
export async function readPartitionCognition(
  client: PostgreSqlClient,
  key: PartitionCognitionKey,
): Promise<EncodedPartitionCognition | undefined> {
  const result = await client.query(
    `SELECT document_version, document, cognition_hash FROM clockgrove.partition_cognition
      WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = $3`,
    [key.tenantId, key.timelineId, key.partitionId],
  );
  return result.rows.length === 0 ? undefined : decodeRecord(result.rows[0]);
}

/** Writes the partition's cognition record once, in the caller's open transaction. */
export async function insertPartitionCognition(
  client: PostgreSqlClient,
  key: PartitionCognitionKey,
  cognition: EncodedPartitionCognition,
): Promise<void> {
  await client.query(
    `INSERT INTO clockgrove.partition_cognition
       (tenant_id, timeline_id, partition_id, privacy_class, document_version, document, cognition_hash)
     VALUES ($1, $2, $3, 'private_cognition', $4, $5::jsonb, $6)`,
    [
      key.tenantId,
      key.timelineId,
      key.partitionId,
      cognition.documentVersion,
      JSON.stringify(cognition.document),
      cognition.cognitionHash,
    ],
  );
}

/** A snapshot's cognition record (`clockgrove.snapshot_cognition`), under the installed ceiling. */
export async function readSnapshotCognition(
  client: PostgreSqlClient,
  tenantId: string,
  snapshotId: string,
): Promise<EncodedPartitionCognition | undefined> {
  const result = await client.query(
    `SELECT document_version, document, cognition_hash FROM clockgrove.snapshot_cognition
      WHERE tenant_id = $1 AND snapshot_id = $2`,
    [tenantId, snapshotId],
  );
  return result.rows.length === 0 ? undefined : decodeRecord(result.rows[0]);
}

/**
 * Writes a snapshot's cognition record; an equal existing one is kept, any other is reported as
 * `false`.
 */
export async function insertSnapshotCognition(
  client: PostgreSqlClient,
  tenantId: string,
  snapshotId: string,
  cognition: EncodedPartitionCognition,
): Promise<boolean> {
  const inserted = await client.query(
    `INSERT INTO clockgrove.snapshot_cognition
       (tenant_id, snapshot_id, privacy_class, document_version, document, cognition_hash)
     VALUES ($1, $2, 'private_cognition', $3, $4::jsonb, $5)
     ON CONFLICT (tenant_id, snapshot_id) DO NOTHING RETURNING snapshot_id`,
    [
      tenantId,
      snapshotId,
      cognition.documentVersion,
      JSON.stringify(cognition.document),
      cognition.cognitionHash,
    ],
  );
  if (inserted.rows.length === 1) return true;
  return (
    (await readSnapshotCognition(client, tenantId, snapshotId))?.cognitionHash ===
    cognition.cognitionHash
  );
}

/**
 * Runs `operation` in the caller's open transaction with `private_cognition` added to the installed
 * ceiling, then reinstalls the caller's own. Only the world owner's own state load and birth handoff
 * use it: the kernel's input has no privacy class, while every other reader keeps its own ceiling.
 */
export async function asWorldOwner<T>(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  operation: () => Promise<T>,
): Promise<T> {
  const own = authorization.privacyCeiling;
  const categories = own.allowedCategories.includes("private_cognition")
    ? own.allowedCategories
    : [...own.allowedCategories, "private_cognition"];
  await client.query("SELECT set_config('app.privacy_ceiling', $1, true)", [
    JSON.stringify({ version: own.version, allowedCategories: categories }),
  ]);
  // A failing operation aborts the transaction, which also discards this transaction-local setting.
  const result = await operation();
  await client.query("SELECT set_config('app.privacy_ceiling', $1, true)", [JSON.stringify(own)]);
  return result;
}
