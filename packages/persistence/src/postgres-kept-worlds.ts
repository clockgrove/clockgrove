import type {
  EnteredWorld,
  EntryRefusal,
  JournalExecuteRequest,
  KeptWorldStore,
  OverseenWorld,
  PackBirth,
  ProvisionedWorld,
  RuntimeAuthorizationContext,
  RuntimeAuthorizationScope,
  RuntimeMetrics,
  StoredPackBirth,
  WorldEntry,
  WorldInvitationOptions,
  WorldInvitationResult,
  WorldStart,
  WorldStartRule,
} from "@clockgrove/application";
import {
  AuthorizationRefusedError,
  BIRTH_VERSION,
  encodeCanonicalNode,
  PackVersionConflictError,
  ProvisioningCaseConflictError,
  recordMetric,
  WORLD_GENESIS_CREATED,
  WORLD_SEED_COMMAND_APPLIED,
  WorldStartRefusedError,
} from "@clockgrove/application";
import { decodeCanonicalNode, decodeOpaqueId } from "@clockgrove/contracts";
import { executeJournalStatement, mapDatabaseError } from "./postgres-journal.js";
import { PostgreSqlPerceptionStore } from "./postgres-perceptions.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { installAuthorization, withClientTransaction } from "./postgres-transaction.js";
import {
  insertLivePartition,
  PostgreSqlWorldProvisioningStore,
  readProvisionedWorld,
} from "./postgres-world-provisioning.js";
import type { R2ObjectEraser } from "./r2-bucket.js";
import { sha256Hex } from "./r2-bucket.js";

/**
 * The worlds people keep (issue 2164). Each birth uses one transaction. Ordinary births take a
 * fixed number of statements. Openings also project their actor journals in stream order.
 */
export class PostgreSqlKeptWorldStore implements KeptWorldStore {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly metrics?: RuntimeMetrics,
  ) {}

  /** Locate only the issuing town or an open destination, including ended invitations. */
  async entryHome(tenants: string[], way: { invitation: string } | { worldId: string }) {
    const { rows } = await this.client.query(
      'SELECT tenant_id AS "tenantId", town AS "worldId" FROM clockgrove.entry_home($1,$2,$3)',
      "invitation" in way
        ? [tenants, null, await digest(way.invitation)]
        : [tenants, way.worldId, null],
    );
    return rows.length === 1 ? (rows[0] as { tenantId: string; worldId: string }) : undefined;
  }

  // A restart wraps birth in the same transaction as surrender. Report only
  // after that transaction commits, and never on a repeated case or confirmation.
  private async birthTransaction<T>(
    authorization: RuntimeAuthorizationContext,
    operation: (start: KeptWorldStore["start"]) => Promise<T>,
  ): Promise<T> {
    let town: string | undefined;
    const result = await withClientTransaction(this.client, { authorization }, () =>
      operation((input) =>
        this.startInTransaction(input, (id) => {
          town = id;
        }),
      ),
    );
    if (town)
      recordMetric(this.metrics, {
        name: "private_worlds_started",
        tenantId: authorization.tenantId,
        worldId: town,
        label: "started",
        value: 1,
      });
    return result;
  }

  start(input: WorldStart): Promise<ProvisionedWorld> {
    return this.birthTransaction(input.authorization, (start) => start(input));
  }

  /** The old world stays playable if any part of the new birth fails. */
  change(
    authorization: RuntimeAuthorizationContext,
    town: string,
    change: { operation: "restart" | "give-up"; privateWorldId: string; confirmation?: string },
    restart: (
      caseId: string,
      entry: WorldEntry,
      time: "own" | "play",
      hash: string,
      store: Pick<KeptWorldStore, "start">,
    ) => Promise<ProvisionedWorld>,
  ) {
    return this.birthTransaction(authorization, async (start) => {
      const { rows } = await this.client.query(
        "SELECT clockgrove.change_kept_world($1,$2,$3,$4,$5) AS answer",
        [
          authorization.tenantId,
          town,
          change.privateWorldId,
          change.operation,
          change.confirmation ?? null,
        ],
      );
      const { answer } = rows[0] as {
        answer:
          | null
          | { status: "confirm"; confirmation: string }
          | { status: "waiting" | "agreed" | "given-up" }
          | { status: "restarted"; caseId: string }
          | { status: "restart"; caseId: string; entry: WorldEntry; clock: unknown; hash: string };
      };
      if (!answer) return { status: "refused" } as const;
      if (answer.status === "restarted")
        return readProvisionedWorld(this.client, authorization.tenantId, answer.caseId);
      if (answer.status !== "restart") return answer;
      const clock = decodeCanonicalNode(answer.clock) as { time?: "play" | "own" };
      return restart(answer.caseId, answer.entry, clock.time ?? "own", answer.hash, {
        start,
      });
    });
  }

  private async startInTransaction(
    request: WorldStart,
    openedTown: (town: string) => void,
  ): Promise<ProvisionedWorld> {
    const { authorization, caseId, keeper, world } = request;
    const { tenantId } = authorization;
    const admitted = await this.client.query(
      "SELECT clockgrove.admit_world($1, $2, $3, $4, $5, $6, $7) AS answer",
      [
        tenantId,
        world.worldId,
        world.timelineId,
        caseId,
        request.requestHash,
        keeper.personId,
        keeper.guest,
      ],
    );
    const { answer } = admitted.rows[0] as { answer: string };
    if (answer === "started") return readProvisionedWorld(this.client, tenantId, caseId);
    if (answer === "conflict") throw new ProvisioningCaseConflictError(tenantId, caseId);
    if (answer === "limit") {
      const { rows } = await this.client.query("SELECT clockgrove.my_kept_worlds($1) AS worlds", [
        tenantId,
      ]);
      throw new WorldStartRefusedError(
        "WORLD_LIMIT_REACHED",
        (rows[0] as { worlds: string[] }).worlds,
      );
    }
    if (answer !== "admitted") throw new WorldStartRefusedError("WORLD_START_RULE_UNSET");
    const input = await this.reserveDeal(request);
    const { journal } = input;
    await this.storePack(tenantId, input.pack);
    await this.insertWorld(input);
    await this.journal(journal);
    for (const place of input.live) await insertLivePartition(this.client, journal, place);
    if (input.opening) {
      const system = {
        tenantId,
        principalId: decodeOpaqueId(`system:world:${world.worldId}`, "PrincipalId"),
        privacyCeiling: authorization.privacyCeiling,
      };
      const [first, ...others] = input.live.map(({ partition }) => partition.partitionId);
      if (first === undefined) throw new TypeError("a world runs on a partition");
      const scope = { tenantId, ...world, partitionId: first };
      await installAuthorization(this.client, system);
      // Every place goes on under the opening's rule state; the minds are the world's, written once.
      const cursors = await this.client.query(
        `INSERT INTO clockgrove.rule_pass_cursors
           (tenant_id,world_id,timeline_id,partition_id,covered_sequence,carry)
           SELECT tenant_id,world_id,timeline_id,partition_id,head_sequence,$5::jsonb
             FROM clockgrove.timeline_partitions
            WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND partition_id = ANY ($4::text[])
           RETURNING partition_id, covered_sequence::text`,
        [
          tenantId,
          world.worldId,
          world.timelineId,
          [first, ...others],
          JSON.stringify(input.opening.carry),
        ],
      );
      const covered = (cursors.rows as { partition_id: string; covered_sequence: string }[]).find(
        ({ partition_id }) => partition_id === first,
      );
      if (covered === undefined || cursors.rows.length !== input.live.length)
        throw new Error("a place of the opening has no partition");
      const written = await new PostgreSqlPerceptionStore(this.client).recordInTransaction(
        system,
        scope,
        0n,
        BigInt(covered.covered_sequence),
        input.opening.drafts.map((draft) => ({ draft, commandId: journal.command.commandId })),
      );
      if (written !== "recorded") throw new Error("unexpected perception cursor at birth");
      await installAuthorization(this.client, authorization);
    }
    if (input.from) {
      const { townWorldId, entry } = input.from;
      openedTown(townWorldId);
      const opened = await this.client.query(
        "SELECT clockgrove.open_world($1, $2, $3, $4) AS opened",
        [tenantId, world.worldId, townWorldId, entry],
      );
      if (!(opened.rows[0] as { opened: boolean }).opened)
        throw new AuthorizationRefusedError(
          "Only someone who may act in the shared world may start a world from it.",
        );
    }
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
  }

  async configure(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    rule: WorldStartRule,
  ): Promise<void> {
    try {
      await withClientTransaction(this.client, { authorization }, () =>
        this.client.query("SELECT clockgrove.configure_world_starts($1, $2, $3, $4, $5, $6)", [
          authorization.tenantId,
          worldId,
          rule.worldsPerPerson,
          rule.guestIdleDays ?? null,
          rule.personIdleDays ?? null,
          rule.guestLimit ?? null,
        ]),
      );
    } catch (error) {
      if ((error as { code?: unknown }).code === "42501")
        throw new AuthorizationRefusedError(
          "Only an owner of the shared world may set its world rule.",
        );
      throw error;
    }
  }

  async readTown(
    authorization: RuntimeAuthorizationContext,
    town: { readonly worldId: string; readonly timelineId: string },
  ): Promise<StoredPackBirth> {
    const { tenantId } = authorization;
    const birth = await new PostgreSqlWorldProvisioningStore(this.client).readBirth({
      authorization,
      ...town,
    } as Parameters<PostgreSqlWorldProvisioningStore["readBirth"]>[0]);
    return withClientTransaction(this.client, { authorization }, async () => {
      const scope = [tenantId, town.worldId, town.timelineId];
      const born = `clockgrove_birth.world_birth_states AS born
          JOIN clockgrove_birth.pack_artifacts AS artifact USING (tenant_id, pack_id, pack_version)`;
      const where = "born.tenant_id = $1 AND born.world_id = $2 AND born.timeline_id = $3";
      const artifact = await this.client.query(
        `SELECT artifact.* FROM ${born} WHERE ${where}`,
        scope,
      );
      const resources = await this.client.query(
        `SELECT resource.resource_kind AS kind, resource.resource_id AS id,
                resource.resource_version AS version, resource.path, resource.sha256, resource.content AS bytes
           FROM ${born}
           JOIN clockgrove_birth.pack_artifact_resources AS resource USING (tenant_id, pack_id, pack_version)
          WHERE ${where} ORDER BY kind, id, version`,
        scope,
      );
      const events = await this.client.query(
        `SELECT event_type, correlation_id, payload FROM clockgrove.events
          WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND event_type = ANY ($4)
          ORDER BY journal_position`,
        [...scope, [WORLD_GENESIS_CREATED, WORLD_SEED_COMMAND_APPLIED]],
      );
      const [pack] = artifact.rows as Record<string, string>[];
      const journal = events.rows as {
        event_type: string;
        correlation_id: string;
        payload: unknown;
      }[];
      const genesis = journal.find(({ event_type }) => event_type === WORLD_GENESIS_CREATED);
      if (pack === undefined || genesis === undefined)
        throw new TypeError("the world's stored birth is not readable");
      return {
        birth,
        artifact: {
          packId: pack.pack_id!,
          version: pack.pack_version!,
          contentHash: pack.content_hash!,
          engineCompatibility: pack.engine_compatibility!,
          resourceManifestHash: pack.resource_manifest_hash!,
          assetManifestHash: pack.asset_manifest_hash!,
          migrationSetHash: pack.migration_set_hash!,
          buildToolVersion: pack.build_tool_version!,
        },
        resources: (resources.rows as StoredPackBirth["resources"]).map((resource) => ({
          ...resource,
          bytes: new Uint8Array(resource.bytes),
        })),
        ...(pack.authoring_declarations && {
          authoringDeclarations:
            pack.authoring_declarations as unknown as StoredPackBirth["authoringDeclarations"],
        }),
        timeline: { tenantId, ...town },
        genesisCommandId: genesis.correlation_id,
        created: genesis.payload as StoredPackBirth["created"],
        seeded: journal
          .filter(({ event_type }) => event_type === WORLD_SEED_COMMAND_APPLIED)
          .map(({ payload }) => payload as StoredPackBirth["seeded"][number]),
      } as StoredPackBirth;
    });
  }

  async enter(
    authorization: RuntimeAuthorizationContext,
    way: { readonly invitation: string } | { readonly worldId: string },
  ): Promise<EnteredWorld | OverseenWorld | undefined> {
    const result = await this.entryDecision(authorization, way);
    return typeof result === "string" ? undefined : result;
  }

  /** A refusal says why only of the invitation presented or of this principal's own stay. */
  async entryDecision(
    authorization: RuntimeAuthorizationContext,
    way: { readonly invitation: string } | { readonly worldId: string },
  ): Promise<EnteredWorld | OverseenWorld | EntryRefusal | undefined> {
    const words = "invitation" in way ? await digest(way.invitation) : null;
    const { rows } = await withClientTransaction(this.client, { authorization }, () =>
      this.client.query(
        `SELECT entered_world_id AS "worldId", entered_timeline_id AS "timelineId",
                entered_space_id AS "spaceId", entered_as AS "as", world_entry AS entry
           FROM clockgrove.enter_world($1, $2, $3)`,
        "invitation" in way
          ? [authorization.tenantId, null, words]
          : [authorization.tenantId, way.worldId, null],
      ),
    );
    const decision = rows[0] as
      | EnteredWorld
      | OverseenWorld
      | { worldId: null; as: EntryRefusal }
      | undefined;
    return decision?.worldId === null ? decision.as : decision;
  }

  async invite(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    kind: EnteredWorld["as"],
    invitation: string | null,
    options: WorldInvitationOptions = {},
  ): Promise<WorldInvitationResult> {
    const words = invitation === null ? null : await digest(invitation);
    const { rows } = await withClientTransaction(this.client, { authorization }, () =>
      this.client.query("SELECT clockgrove.invite_to_world($1,$2,$3,$4,$5,$6,$7,$8) AS answer", [
        authorization.tenantId,
        worldId,
        kind,
        words,
        options.singleUse ?? false,
        options.personId ?? null,
        options.starting ?? false,
        options.capacity ?? null,
      ]),
    );
    const { answer } = rows[0] as { answer: string };
    switch (answer) {
      case "withdrawn":
      case "refused":
      case "one":
      case "world-full":
      case "world-over":
        return answer;
      default:
        return { validUntil: answer };
    }
  }

  /**
   * Whether a private world's clock may rest until someone comes: not while a member who is away waits
   * to be told of any of the kinds of `news`. Null for a town, which never rests.
   */
  async unattended(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    news: readonly string[],
  ): Promise<boolean | null> {
    const { rows } = await withClientTransaction(this.client, { authorization }, () =>
      this.client.query(
        `SELECT CASE WHEN alone THEN NOT clockgrove.world_awaits_news($1, $2, $3) ELSE alone END AS unattended
           FROM clockgrove.world_unattended($1, $2) AS alone`,
        [authorization.tenantId, worldId, news],
      ),
    );
    return (rows[0] as { unattended: boolean | null }).unattended;
  }

  async markCopyRead(
    authorization: RuntimeAuthorizationContext,
    { worldId, timelineId, spaceId }: Omit<RuntimeAuthorizationScope, "tenantId">,
  ): Promise<void> {
    await withClientTransaction(this.client, { authorization }, () =>
      this.client.query("SELECT clockgrove.mark_copy_read($1,$2,$3,$4)", [
        authorization.tenantId,
        worldId,
        timelineId,
        spaceId,
      ]),
    );
  }

  async markPlayed(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    waiting: boolean | null,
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

  private async reserveDeal(input: WorldStart): Promise<WorldStart> {
    if (!input.deal || !input.from) return input;
    const key = [input.authorization.tenantId, input.from.townWorldId];
    const { rows } = await this.client.query(
      "SELECT private_deal_cursor FROM clockgrove.worlds WHERE tenant_id=$1 AND world_id=$2 FOR NO KEY UPDATE",
      key,
    );
    if (!rows.length) throw new AuthorizationRefusedError("Unknown world.");
    const { start, next } = input.deal(
      (rows[0] as { private_deal_cursor: string | null }).private_deal_cursor,
    );
    await this.client.query(
      "UPDATE clockgrove.worlds SET private_deal_cursor=$3 WHERE tenant_id=$1 AND world_id=$2",
      [...key, next],
    );
    return start;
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
          seed_projection_hash, birth_key, deal_streams)
       VALUES ($1, $2, $3, $12, $7, $8, $9, $13, $14, $15::jsonb, $16::jsonb, $17::bigint, $18, $19, $20::jsonb)`,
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
        JSON.stringify(encodeCanonicalNode(input.clock)),
        birth.simulationEpoch,
        header.seedProjectionHash,
        input.birthKey,
        JSON.stringify(input.dealStreams) ?? null,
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
  reportFailures?: (failed: number) => void,
): Promise<number> {
  const { rows } = await client.query("SELECT statement_timestamp()::text AS cutoff");
  const { cutoff } = rows[0] as { cutoff: string };
  let deleted = 0;
  let failed = 0;
  for (let taken = 0; taken < limit; taken += 1) {
    const outcome = await withClientTransaction(client, {}, async () => {
      const page = await client.query(
        "SELECT storage_key, tenant_id, removal_id FROM clockgrove.take_expired_object($1)",
        [cutoff],
      );
      const [row] = page.rows as {
        storage_key: string | null;
        tenant_id: string;
        removal_id: string;
      }[];
      if (!row) return "empty";
      if (row.storage_key === null) return "shared";
      if (!eraser) return "failed";
      try {
        await eraser.delete(row.storage_key);
      } catch {
        return "failed";
      }
      await client.query("SELECT clockgrove.expired_object_deleted($1, $2)", [
        row.tenant_id,
        row.removal_id,
      ]);
      return "deleted";
    });
    if (outcome === "empty") break;
    if (outcome === "deleted") deleted += 1;
    if (outcome === "failed") failed += 1;
  }
  if (failed) reportFailures?.(failed);
  return deleted;
}

const base64 = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");

/** An invitation is stored only as this digest of its words. */
const digest = (invitation: string) => sha256Hex(new TextEncoder().encode(invitation));
