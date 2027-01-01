import type {
  EncodedDecisionCognitionReads,
  EncodedPartitionCognition,
  EncodedUtilityInput,
  RuntimeAuthorizationContext,
} from "@clockgrove/application";

import { captureRowsJson, chainCaptures, forgetCapture } from "./postgres-capture-chain.js";
import { queryInParts } from "./postgres-statement-parts.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";

type Row = Readonly<Record<string, unknown>>;

/** The partition a cognition record belongs to. */
export interface PartitionCognitionKey {
  readonly tenantId: string;
  readonly timelineId: string;
  readonly partitionId: string;
}

/** One cognition record row (`document_version`, `document`, `cognition_hash`). */
export function decodePartitionCognitionRow(value: unknown): EncodedPartitionCognition {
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
 * none or the ceiling lacks `private_cognition` (row-level security decides). The branch owner
 * reads the private snapshot pinned by the fork without copying it into the branch.
 */
export async function readPartitionCognition(
  client: PostgreSqlClient,
  key: PartitionCognitionKey,
  fromFork = false,
): Promise<EncodedPartitionCognition | undefined> {
  return (await readPlaceCognition(client, key, [key.partitionId], fromFork)).get(key.partitionId);
}

export async function readPlaceCognition(
  client: PostgreSqlClient,
  key: Pick<PartitionCognitionKey, "tenantId" | "timelineId">,
  partitions: readonly string[],
  fromFork: boolean,
) {
  const result = await client.query(
    fromFork
      ? `SELECT ref->>'partitionId' AS partition_id, saved.document_version, saved.document, saved.cognition_hash
           FROM clockgrove.fork_manifests cut CROSS JOIN LATERAL jsonb_array_elements(cut.manifest->'baseSnapshots') ref
           JOIN clockgrove.snapshot_cognition saved ON saved.tenant_id=cut.tenant_id AND saved.snapshot_id=ref->>'snapshotId'
          WHERE cut.tenant_id=$1 AND cut.branch_timeline_id=$2 AND ref->>'partitionId'=ANY($3::text[])`
      : `SELECT partition_id, document_version, document, cognition_hash FROM clockgrove.partition_cognition
      WHERE tenant_id = $1 AND timeline_id = $2 AND partition_id = ANY($3::text[])`,
    [key.tenantId, key.timelineId, partitions],
  );
  return new Map(
    result.rows.map(
      (value) =>
        [
          (value as { partition_id: string }).partition_id,
          decodePartitionCognitionRow(value),
        ] as const,
    ),
  );
}

/**
 * Writes the partition's cognition record once, in the caller's open transaction. The writer policy
 * (migration 0094) requires `writer.principalId` to be the session principal and
 * `writer.authorityDecisionId` an allowing decision for `writer.commandId` this transaction recorded.
 */
export async function insertPartitionCognition(
  client: PostgreSqlClient,
  key: PartitionCognitionKey,
  writer: Readonly<{ principalId: string; commandId: string; authorityDecisionId: string }>,
  cognition: EncodedPartitionCognition | undefined,
): Promise<void> {
  await client.query(
    `INSERT INTO clockgrove.partition_cognition
       (tenant_id, timeline_id, partition_id, privacy_class, document_version, document, cognition_hash,
        principal_id, command_id, authority_decision_id)
     SELECT $1, $2, $3, 'private_cognition', $4::integer, $5::jsonb, $6, $7, $8, $9
      WHERE $4::integer IS NOT NULL`,
    [
      key.tenantId,
      key.timelineId,
      key.partitionId,
      cognition?.documentVersion ?? null,
      cognition === undefined ? null : JSON.stringify(cognition.document),
      cognition?.cognitionHash ?? null,
      writer.principalId,
      writer.commandId,
      writer.authorityDecisionId,
    ],
  );
}

/**
 * Writes the read records of a command's routine decisions (`clockgrove.decision_cognition_reads`,
 * migration 0090), in the caller's open transaction, in one statement. Each row names the session
 * principal and the command's allowing authority decision, which the writer policy requires this
 * transaction to have recorded. The same statement stores scorer inputs independently for every
 * captured utility draft, including drafts that read no private cognition, each as its difference
 * from the one before (`chainCaptures`). Call what it gives back once the transaction commits.
 */
export async function insertDecisionCognitionReads(
  client: PostgreSqlClient,
  key: PartitionCognitionKey,
  command: Readonly<{ commandId: string; principalId: string; authorityDecisionId: string }>,
  records: readonly EncodedDecisionCognitionReads[],
  captures: readonly EncodedUtilityInput[] = [],
): Promise<(() => void) | undefined> {
  if (!records.length && !captures.length) return undefined;
  const chain = chainCaptures(key, [{ commandId: command.commandId, captures }]);
  const { rows } = await queryInParts(
    client,
    `WITH capture AS MATERIALIZED (
       SELECT * FROM json_to_recordset($8::json) AS item(draft_index integer, hash text, document json,
              prior_command_id text, prior_draft_index integer, prior_hash text, links integer)
     ), held AS MATERIALIZED (
       SELECT NOT EXISTS (
         SELECT 1 FROM capture WHERE prior_hash IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM clockgrove.decision_utility_inputs prior
            WHERE (prior.tenant_id,prior.timeline_id,prior.partition_id,prior.command_id,prior.draft_index)
                =($1,$2,$3,capture.prior_command_id,capture.prior_draft_index)
              AND prior.input_hash=capture.prior_hash AND prior.links=capture.links-1)) AS prior
     ), retained_inputs AS (
       INSERT INTO clockgrove.decision_utility_inputs
         (tenant_id,timeline_id,partition_id,command_id,draft_index,principal_id,authority_decision_id,
          document,input_hash,prior_command_id,prior_draft_index,links)
       SELECT $1,$2,$3,$4,draft_index,$6,$7,document,hash,prior_command_id,prior_draft_index,links
         FROM capture WHERE (SELECT prior FROM held)
     ), retained_reads AS (
       INSERT INTO clockgrove.decision_cognition_reads
         (tenant_id, timeline_id, partition_id, command_id, draft_index, object_id, simulation_time,
          privacy_class, document_version, document, reads_hash, principal_id, authority_decision_id)
       SELECT $1, $2, $3, $4, item.draft_index, item.object_id, item.simulation_time::bigint,
              'private_cognition', item.document_version, item.document, item.reads_hash, $6, $7
         FROM jsonb_to_recordset($5::jsonb) AS item(draft_index integer, object_id text,
              simulation_time text, document_version integer, document jsonb, reads_hash text)
        WHERE (SELECT prior FROM held)
     ) SELECT prior FROM held`,
    [
      key.tenantId,
      key.timelineId,
      key.partitionId,
      command.commandId,
      JSON.stringify(
        records.map((record) => ({
          draft_index: record.draftIndex,
          object_id: record.objectId,
          simulation_time: record.simulationTime.toString(),
          document_version: record.documentVersion,
          document: record.document,
          reads_hash: record.readsHash,
        })),
      ),
      command.principalId,
      command.authorityDecisionId,
      captureRowsJson(chain.rows),
    ],
  );
  if ((rows[0] as Row).prior === true) return chain.committed;
  // The capture this process remembers is not in this database: the first is written whole.
  forgetCapture(key);
  return insertDecisionCognitionReads(client, key, command, records, captures);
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
  return result.rows.length === 0 ? undefined : decodePartitionCognitionRow(result.rows[0]);
}

/**
 * The caller's open transaction must have inserted every corresponding snapshot row
 * under the writer policy (migration 0094).
 */
export async function insertSnapshotCognitions(
  client: PostgreSqlClient,
  tenantId: string,
  sidecars: readonly { snapshotId: string; cognition: EncodedPartitionCognition }[],
): Promise<void> {
  await client.query(
    `INSERT INTO clockgrove.snapshot_cognition
       (tenant_id,snapshot_id,privacy_class,document_version,document,cognition_hash)
     SELECT $1,snapshot_id,'private_cognition',document_version,document,cognition_hash
       FROM jsonb_populate_recordset(NULL::clockgrove.snapshot_cognition,$2)`,
    [
      tenantId,
      JSON.stringify(
        sidecars.map(({ snapshotId, cognition }) => ({
          snapshot_id: snapshotId,
          document_version: cognition.documentVersion,
          document: cognition.document,
          cognition_hash: cognition.cognitionHash,
        })),
      ),
    ],
  );
}

/**
 * Runs `operation` in the caller's open transaction with `private_cognition` added to the installed
 * ceiling and the owner step marked on `step`'s timeline (`app.world_step`, so space confinement
 * reads every actor of that timeline and its fork ancestors, issue 1236), then reinstalls the
 * caller's own, even when `operation` throws. Only the world owner's own state load and birth handoff
 * use it: the kernel's input has no privacy class, while every other reader keeps its own ceiling and
 * spaces.
 */
export async function asWorldOwner<T>(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  step: { readonly worldId: string; readonly timelineId: string },
  operation: () => Promise<T>,
): Promise<T> {
  const own = authorization.privacyCeiling;
  const categories = own.allowedCategories.includes("private_cognition")
    ? own.allowedCategories
    : [...own.allowedCategories, "private_cognition"];
  await client.query(
    `SELECT set_config('app.privacy_ceiling', $1, true), set_config('app.world_step', $2, true),
            set_config('app.world_step_timeline', $3, true)`,
    [
      JSON.stringify({ version: own.version, allowedCategories: categories }),
      step.worldId,
      step.timelineId,
    ],
  );
  try {
    return await operation();
  } finally {
    // An aborted transaction refuses the reset; PostgreSQL discards these settings with it.
    await client
      .query(
        `SELECT set_config('app.privacy_ceiling', $1, true), set_config('app.world_step', '', true),
                set_config('app.world_step_timeline', '', true)`,
        [JSON.stringify(own)],
      )
      .catch(() => undefined);
  }
}
