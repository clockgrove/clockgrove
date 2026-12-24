import type {
  JournalExecuteRequest,
  KeptWorldStore,
  PackBirth,
  ProvisionedWorld,
  RuntimeAuthorizationContext,
  WorldStart,
  WorldStartRule,
} from "@clockgrove/application";
import {
  AuthorizationRefusedError,
  BIRTH_VERSION,
  PackVersionConflictError,
  ProvisioningCaseConflictError,
  WorldStartRefusedError,
} from "@clockgrove/application";

import { executeJournalStatement, mapDatabaseError } from "./postgres-journal.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientTransaction } from "./postgres-transaction.js";
import { insertLivePartition, readProvisionedWorld } from "./postgres-world-provisioning.js";
import type { R2ObjectEraser } from "./r2-bucket.js";

/**
 * The worlds people keep (issue 2164). A birth is one transaction with a fixed number of statements:
 * each table's rows go in one statement, however many there are.
 */
export class PostgreSqlKeptWorldStore implements KeptWorldStore {
  constructor(private readonly client: PostgreSqlClient) {}

  start(input: WorldStart): Promise<ProvisionedWorld> {
    const { authorization, caseId, keeper, world, journal } = input;
    const { tenantId } = authorization;
    return withClientTransaction(this.client, { authorization }, async () => {
      const admitted = await this.client.query(
        "SELECT clockgrove.admit_world($1, $2, $3, $4, $5, $6, $7) AS answer",
        [
          tenantId,
          world.worldId,
          world.timelineId,
          caseId,
          input.requestHash,
          keeper.personId,
          keeper.guest,
        ],
      );
      const { answer } = admitted.rows[0] as { answer: string };
      if (answer === "started") return readProvisionedWorld(this.client, tenantId, caseId);
      if (answer === "conflict") throw new ProvisioningCaseConflictError(tenantId, caseId);
      if (answer === "limit") throw new WorldStartRefusedError("WORLD_LIMIT_REACHED");
      if (answer !== "admitted") throw new WorldStartRefusedError("WORLD_START_RULE_UNSET");
      await this.storePack(tenantId, input.pack);
      await this.insertWorld(input);
      await this.journal(journal);
      await insertLivePartition(this.client, journal, input.live);
      const { packId, version, contentHash } = input.pack.genesis.artifact;
      return {
        tenantId,
        caseId,
        ...input.world,
        installationId: input.installationId,
        packId,
        packVersion: version,
        contentHash,
        lifecycleStatus: "ready",
      };
    });
  }

  async configure(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    rule: WorldStartRule,
  ): Promise<void> {
    try {
      await withClientTransaction(this.client, { authorization }, () =>
        this.client.query("SELECT clockgrove.configure_world_starts($1, $2, $3, $4, $5)", [
          authorization.tenantId,
          worldId,
          rule.worldsPerPerson,
          rule.guestIdleDays ?? null,
          rule.personIdleDays ?? null,
        ]),
      );
    } catch (error) {
      if ((error as { code?: unknown }).code === "42501")
        throw new AuthorizationRefusedError("Only an owner of the town may set its world rule.");
      throw error;
    }
  }

  async markPlayed(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    waiting: boolean,
  ): Promise<boolean> {
    const { rows } = await withClientTransaction(this.client, { authorization }, () =>
      this.client.query("SELECT clockgrove.mark_world_played($1, $2, $3) AS marked", [
        authorization.tenantId,
        worldId,
        waiting,
      ]),
    );
    return (rows[0] as { marked: boolean }).marked;
  }

  /** Stores the pack and its birth unless the tenant has them: one read, and one write the first time. */
  private async storePack(tenantId: string, pack: PackBirth): Promise<void> {
    const { artifact, resources, authoringDeclarations } = pack.genesis;
    const key = [tenantId, artifact.packId, artifact.version];
    const stored = () =>
      this.client.query(
        `SELECT artifact.content_hash, birth.pack_id IS NOT NULL AS born
           FROM clockgrove_birth.pack_artifacts AS artifact
           LEFT JOIN clockgrove_birth.pack_births AS birth USING (tenant_id, pack_id, pack_version)
          WHERE artifact.tenant_id = $1 AND artifact.pack_id = $2 AND artifact.pack_version = $3`,
        key,
      );
    let [found] = (await stored()).rows as { content_hash: string; born: boolean }[];
    if (!found?.born) {
      await this.client.query(
        `WITH artifact AS (
           INSERT INTO clockgrove_birth.pack_artifacts
             (tenant_id, pack_id, pack_version, content_hash, engine_compatibility,
              resource_manifest_hash, asset_manifest_hash, migration_set_hash, build_tool_version,
              authoring_declarations)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
           ON CONFLICT DO NOTHING RETURNING 1
         ), resources AS (
           INSERT INTO clockgrove_birth.pack_artifact_resources
             (tenant_id, pack_id, pack_version, resource_kind, resource_id, resource_version, path,
              sha256, content)
           SELECT $1, $2, $3, kind, id, version, path, sha256, decode(content, 'base64')
             FROM artifact, jsonb_to_recordset($11::jsonb)
               AS resource(kind text, id text, version integer, path text, sha256 text, content text)
         )
         INSERT INTO clockgrove_birth.pack_births
           (tenant_id, pack_id, pack_version, birth, graph, genesis_event_id)
         VALUES ($1, $2, $3, $12::jsonb, $13::jsonb, $14) ON CONFLICT DO NOTHING`,
        [
          ...key,
          artifact.contentHash,
          artifact.engineCompatibility,
          artifact.resourceManifestHash,
          artifact.assetManifestHash,
          artifact.migrationSetHash,
          artifact.buildToolVersion,
          authoringDeclarations ? JSON.stringify(authoringDeclarations) : null,
          JSON.stringify(
            resources.map(({ bytes, ...resource }) => ({ ...resource, content: base64(bytes) })),
          ),
          JSON.stringify(pack.shared),
          JSON.stringify(pack.graph),
          pack.genesisEventId,
        ],
      );
      [found] = (await stored()).rows as { content_hash: string; born: boolean }[];
    }
    if (found?.content_hash !== artifact.contentHash)
      throw new PackVersionConflictError(
        artifact.packId,
        artifact.version,
        found?.content_hash ?? "",
        artifact.contentHash,
      );
  }

  /** The world's routes, its case, installation and birth header, in one statement. */
  private async insertWorld(input: WorldStart): Promise<void> {
    const { world, header, pack } = input;
    const { artifact, seedCommands } = pack.genesis;
    const { birth } = pack.shared;
    await this.client.query(
      `WITH place AS (
         SELECT * FROM jsonb_to_recordset($4::jsonb)
           AS place("partitionId" text, "spaceId" text, "streamId" text)
       ), partitions AS (
         INSERT INTO clockgrove.timeline_partitions
           (tenant_id, world_id, timeline_id, partition_id, space_id)
         SELECT $1, $2, $3, "partitionId", "spaceId" FROM place
       ), streams AS (
         INSERT INTO clockgrove.streams
           (tenant_id, world_id, timeline_id, partition_id, space_id, stream_id)
         SELECT $1, $2, $3, "partitionId", "spaceId", "streamId" FROM place
       ), started AS (
         INSERT INTO clockgrove_birth.provisioning_cases
           (tenant_id, case_id, request_hash, pack_id, pack_version, content_hash, status,
            seeded_commands, world_id)
         VALUES ($1, $5, $6, $7, $8, $9, 'ready', $10, $2)
       ), installation AS (
         INSERT INTO clockgrove_birth.pack_installations
           (tenant_id, installation_id, case_id, world_id, pack_id, pack_version, content_hash, status)
         VALUES ($1, $11, $5, $2, $7, $8, $9, 'installed')
       )
       INSERT INTO clockgrove_birth.world_birth_states
         (tenant_id, world_id, timeline_id, birth_version, pack_id, pack_version, content_hash,
          state_schema_version, state_partition_id, scalars, clock_policy, simulation_epoch,
          seed_projection_hash, birth_key)
       VALUES ($1, $2, $3, $12, $7, $8, $9, $13, $14, $15::jsonb, $16::jsonb, $17::bigint, $18, $19)`,
      [
        input.authorization.tenantId,
        world.worldId,
        world.timelineId,
        JSON.stringify(input.partitions),
        input.caseId,
        input.requestHash,
        artifact.packId,
        artifact.version,
        artifact.contentHash,
        seedCommands.length,
        input.installationId,
        BIRTH_VERSION,
        birth.stateSchemaVersion,
        header.statePartitionId,
        JSON.stringify(header.scalars),
        JSON.stringify(birth.clockPolicy),
        birth.simulationEpoch,
        header.seedProjectionHash,
        input.birthKey,
      ],
    );
  }

  private async journal(request: JournalExecuteRequest): Promise<void> {
    try {
      await executeJournalStatement(this.client, request);
    } catch (error) {
      throw mapDatabaseError(error, request);
    }
  }
}

/**
 * Deletes up to `limit` kept worlds nobody has played for as long as their operator's rule allows,
 * and returns how many. It takes no authorization: the database decides which.
 */
export async function expireIdleWorlds(client: PostgreSqlClient, limit: number): Promise<number> {
  const { rows } = await withClientTransaction(client, {}, () =>
    client.query("SELECT clockgrove.expire_idle_worlds($1) AS gone", [limit]),
  );
  return (rows[0] as { gone: number }).gone;
}

/**
 * Deletes from the bucket up to `limit` objects that expired worlds stored and no artifact names any
 * more, and returns how many. Unlike an artifact's other bucket calls, each deletion runs inside its
 * own transaction, which holds the object's key against a new reference to the same bytes.
 */
export async function deleteExpiredObjects(
  client: PostgreSqlClient,
  eraser: R2ObjectEraser | undefined,
  limit: number,
): Promise<number> {
  let deleted = 0;
  for (let taken = 0; taken < limit; taken += 1) {
    const object = await withClientTransaction(client, {}, async () => {
      const { rows } = await client.query(
        "SELECT storage_key, unused FROM clockgrove.take_expired_object()",
      );
      const [row] = rows as { storage_key: string; unused: boolean }[];
      if (row?.unused) {
        if (eraser === undefined) throw new Error("artifact bucket unavailable");
        await eraser.delete(row.storage_key);
      }
      return row;
    });
    if (object === undefined) break;
    if (object.unused) deleted += 1;
  }
  return deleted;
}

const base64 = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
