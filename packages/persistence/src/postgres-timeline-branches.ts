import {
  type ArtifactStore,
  AuthorizationRefusedError,
  type BranchBaseState,
  type BranchChangesetCatalog,
  type BranchManifestRecord,
  BranchRefusedError,
  type BranchReplayPorts,
  type BranchReplayVerification,
  branchBaseState,
  branchTimelineId,
  type CanonicalNode,
  changesetApplicationDeclaration,
  compileAtFork,
  type DecodeResource,
  decodeCanonicalNode,
  decodeTimelineClockPolicy,
  type EncodedPartitionState,
  encodePartitionState,
  type ForkManifest,
  type ForkPartitionHead,
  type ForkRequest,
  type ForkScheduleHash,
  type InspectedSchedule,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  JournalReadIntegrityError,
  type PartitionStateDocument,
  type PerceptionReplayBaseline,
  physicalSources,
  plainValue,
  preparePhysicalPromotion,
  promotionConflictId,
  promotionRefusalKind,
  type RelationshipOwnerDeath,
  type ReplayMode,
  type RuntimeAuthorizationContext,
  type RuntimeAuthorizationScope,
  readdressBranchDocument,
  replayPartition,
  retainedPromotionSource,
  type SnapshotRef,
  scheduleQueueHash,
  VISITOR_REPLAYED_TYPES,
  verifyBranchReplay,
  verifyCognitiveEvents,
  verifyForkManifest,
  WORLD_KERNEL_EVENT_TYPES,
  type WorldPartitionScope,
  worldStateHash,
} from "@clockgrove/application";
import type {
  PackUpgradeEvidence,
  PromotionAnswer,
  PromotionConfirmation,
} from "@clockgrove/contracts";
import {
  type CognitiveEventDraft,
  type CommandId,
  decodeOpaqueId,
  PREVIEW_METRICS_LIMITS,
  type TimelineId,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type {
  AuthoredRuleChange,
  AuthoringDefinitions,
  PreviewSeedStock,
  RuleDefinition,
  WorldEvent,
} from "@clockgrove/domain";
import { PostgreSqlChangesetApplications } from "./postgres-changeset-applications.js";
import { COGNITIVE_READ_LIMIT } from "./postgres-cognitive-journal.js";
import { COGNITIVE_OVERLAY_CTE } from "./postgres-cognitive-overlay.js";
import { asWorldOwner } from "./postgres-partition-cognition.js";
import { PostgreSqlPerceptionStore } from "./postgres-perceptions.js";
import { admitPreviewActivity } from "./postgres-preview-activity.js";
import { PostgreSqlRuleFiringStore } from "./postgres-rule-firings.js";
import { PostgreSqlRuleReplayReader } from "./postgres-rule-replay.js";
import { insertInitialSchedules, insertStateRows } from "./postgres-schedules.js";
import { PostgreSqlSnapshotStore } from "./postgres-snapshots.js";
import { type PostgreSqlClient, withClientTransaction } from "./postgres-transaction.js";
import {
  type HydratedWorldOwner,
  PostgreSqlWorldOwnerReader,
  type WorldOwnerRoute,
} from "./postgres-world-owner.js";
import { PostgreSqlWorldProvisioningStore } from "./postgres-world-provisioning.js";

interface InheritedDeath {
  readonly sequence: bigint;
  death: RelationshipOwnerDeath;
}

// Keep only the most recent immutable fork: adjacent recovery pages reuse verified work without
// retaining a cache entry per world. Never retain authorization, connections or branch authority.
let inheritedDeathBaseline:
  | {
      readonly key: string;
      readonly verified: {
        readonly base: BranchBaseState;
        readonly deaths: ReadonlyMap<string, InheritedDeath>;
      };
    }
  | undefined;

/** Physical replay and lazy partition storage for an authorized preview branch. */
export class PostgreSqlBranchTimelines {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly replayPorts: {
      readonly artifacts: ArtifactStore;
      readonly decodeResource: DecodeResource;
    },
  ) {}

  async closeCopy(context: TrustedExecutionContext, child: TimelineId): Promise<void> {
    await withClientTransaction(this.client, { authorization: context }, async () => {
      const result = await this.client.query(
        "SELECT clockgrove.close_copy($1,$2,$3,$4,$5,$6) AS closed",
        [
          context.tenantId,
          context.worldId,
          context.timelineId,
          context.spaceId,
          context.worldMembershipId,
          child,
        ],
      );
      if (!(result.rows[0] as { closed: boolean | null }).closed)
        throw new AuthorizationRefusedError("a current owner must close a copy of this world");
    });
  }

  /** A current live author archives a child of that same live timeline. Retries keep the original deadline. */
  async archive(context: TrustedExecutionContext, branchTimelineId: TimelineId): Promise<string> {
    if (
      !context.worldId ||
      !context.timelineId ||
      !context.spaceId ||
      !context.worldMembershipId ||
      !context.grants.some((grant) => grant === "runtime:world-author")
    )
      throw new AuthorizationRefusedError("a live author must archive its branch");
    return withClientTransaction(this.client, { authorization: context }, async () => {
      const result = await this.client.query(
        "SELECT clockgrove.archive_physical_branch($1,$2,$3,$4,$5,$6)::text AS archived_at",
        [
          context.tenantId,
          context.worldId,
          context.timelineId,
          branchTimelineId,
          context.spaceId,
          context.worldMembershipId,
        ],
      );
      const row = result.rows[0] as { archived_at: string | null };
      if (!row.archived_at)
        throw new AuthorizationRefusedError("a live author must archive its branch");
      return row.archived_at;
    });
  }

  /** One bounded maintenance claim; each branch retires atomically using its world's own principal. */
  async retireNextArchived(): Promise<boolean> {
    const result = await withClientTransaction(this.client, {}, () =>
      this.client.query("SELECT * FROM clockgrove.due_physical_branch_retirement()"),
    );
    const row = result.rows[0] as
      | { tenant_id: string; world_id: string; timeline_id: string; principal_id: string }
      | undefined;
    if (!row) return false;
    const authorization: RuntimeAuthorizationContext = {
      tenantId: decodeOpaqueId(row.tenant_id, "TenantId"),
      principalId: decodeOpaqueId(row.principal_id, "PrincipalId"),
      privacyCeiling: { version: 1, allowedCategories: [] },
    };
    return withClientTransaction(this.client, { authorization }, async () => {
      const deleted = await this.client.query(
        "SELECT clockgrove.retire_physical_branch($1,$2,$3) AS retired",
        [row.tenant_id, row.world_id, row.timeline_id],
      );
      return (deleted.rows[0] as { retired: boolean }).retired;
    });
  }

  async verifyReplay(
    context: TrustedExecutionContext,
    scope: WorldPartitionScope,
    mode: ReplayMode,
  ): Promise<BranchReplayVerification> {
    if (
      context.tenantId !== scope.tenantId ||
      context.worldId !== scope.worldId ||
      context.timelineId === undefined ||
      context.worldMembershipId === undefined ||
      !context.grants.some((grant) => grant === "runtime:world-inspect") ||
      !context.privacyCeiling.allowedCategories.includes("public_scene") ||
      !context.privacyCeiling.allowedCategories.includes("private_cognition")
    )
      throw new AuthorizationRefusedError(
        "branch replay needs world inspection authority and public_scene and private_cognition ceilings",
      );

    const record = await this.readManifest(context, scope, context.timelineId);
    const authorization = publicAuthorization(context);
    const partition = {
      ...scope,
      ...(context.spaceId === undefined ? {} : { spaceId: context.spaceId }),
    };
    return verifyBranchReplay(authorization, partition, record, mode, this.ports(scope));
  }

  /** Rebuild a named historical material checkpoint under the original author's current grants. */
  async comparisonHistory(
    context: TrustedExecutionContext,
    scope: WorldPartitionScope & { spaceId: NonNullable<TrustedExecutionContext["spaceId"]> },
    expectedManifestHash: string,
    to: bigint,
  ) {
    if (
      !context.timelineId ||
      !context.worldMembershipId ||
      context.tenantId !== scope.tenantId ||
      context.worldId !== scope.worldId ||
      context.spaceId !== scope.spaceId
    )
      throw new AuthorizationRefusedError("comparison history requires the parent author");
    const record = await withClientTransaction(
      this.client,
      { authorization: context, begin: "BEGIN READ ONLY" },
      async () => {
        const cut = await this.client.query(
          `SELECT cut.manifest,cut.manifest_hash AS "manifestHash" FROM clockgrove.fork_manifests cut
        CROSS JOIN LATERAL clockgrove.preview_comparison_access(cut.tenant_id,cut.world_id,cut.parent_timeline_id,$4,$5,cut.branch_timeline_id) access
        WHERE (cut.tenant_id,cut.world_id,cut.parent_timeline_id,cut.branch_timeline_id)=($1,$2,$3,$6)
          AND access.public_evidence AND access.private_evidence`,
          [
            scope.tenantId,
            scope.worldId,
            context.timelineId,
            scope.spaceId,
            context.worldMembershipId,
            scope.timelineId,
          ],
        );
        const result = cut.rows[0] as BranchManifestRecord | undefined;
        if (!result) throw new AuthorizationRefusedError("comparison author access expired");
        return result;
      },
    );
    if (record.manifestHash !== expectedManifestHash)
      throw new BranchRefusedError("manifest_hash_mismatch");
    const head = record.manifest.partitionHeads.find(
      (head) => head.partitionId === scope.partitionId && head.spaceId === scope.spaceId,
    );
    const snapshot = record.manifest.baseSnapshots.find(
      (entry) => entry.partitionId === scope.partitionId,
    );
    if (!head || !snapshot || snapshot.coveredPartitionSequence !== head.headSequence) return;
    const from = BigInt(head.headSequence);
    if (to < from) return;
    if (to - from > BigInt(PREVIEW_METRICS_LIMITS.historicalEvents))
      throw new BranchRefusedError("compare_too_large");
    const publicContext = publicAuthorization(context);
    const bounds = await withClientTransaction(
      this.client,
      { authorization: publicContext, begin: "BEGIN READ ONLY" },
      async () => {
        const result = await this.client.query(
          `SELECT a.byte_length AS base_bytes,
        (SELECT coalesce(sum(octet_length(e.event_bytes)),0)::text FROM clockgrove.events e
          WHERE (e.tenant_id,e.world_id,e.timeline_id,e.partition_id)=($1,$2,$3,$4) AND e.partition_sequence>$5 AND e.partition_sequence<=$6) AS event_bytes
        FROM clockgrove.artifact_references a WHERE (a.tenant_id,a.world_id,a.timeline_id,a.partition_id,a.space_id,a.artifact_id)=($1,$2,$7,$4,$8,$9)
          AND a.privacy_class='public_scene'`,
          [
            scope.tenantId,
            scope.worldId,
            scope.timelineId,
            scope.partitionId,
            from.toString(),
            to.toString(),
            context.timelineId,
            scope.spaceId,
            snapshot.artifactId,
          ],
        );
        return result.rows[0] as { base_bytes: string | number; event_bytes: string } | undefined;
      },
    );
    if (!bounds) return;
    if (
      BigInt(bounds.base_bytes) > BigInt(PREVIEW_METRICS_LIMITS.documentBytes) ||
      BigInt(bounds.event_bytes) > BigInt(PREVIEW_METRICS_LIMITS.historicalEventBytes)
    )
      throw new BranchRefusedError("compare_too_large");
    return (await this.replayPhysicalSuffix(publicContext, scope, record, to)).state;
  }

  /** The rule worker resumes on the branch suffix at the cut, with only the settings then committed. */
  async ruleBaseline(authorization: RuntimeAuthorizationContext, scope: WorldPartitionScope) {
    return (await this.ruleSources(authorization, scope)).branch;
  }

  /** Use the route read to skip journal lookups on worlds with only installed pack rules. */
  async ruleSources(authorization: RuntimeAuthorizationContext, scope: WorldPartitionScope) {
    if (
      authorization.tenantId !== scope.tenantId ||
      authorization.principalId !== `system:world:${scope.worldId}`
    )
      throw new AuthorizationRefusedError(
        "branch rule replay requires the world's system principal",
      );
    const route = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () =>
        (
          await this.client.query(
            `SELECT t.kind, EXISTS(SELECT FROM clockgrove.events e WHERE (e.tenant_id,e.world_id)=(t.tenant_id,t.world_id)
          AND e.timeline_id IN (t.timeline_id,t.parent_timeline_id) AND e.event_type='rule.authored') AS authored
         FROM clockgrove.timelines t WHERE (t.tenant_id,t.world_id,t.timeline_id)=($1,$2,$3)`,
            [scope.tenantId, scope.worldId, scope.timelineId],
          )
        ).rows[0] as { kind: string; authored: boolean } | undefined,
    );
    const authored = route?.authored ?? false;
    if (route?.kind !== "branch") return { authored, branch: undefined };
    const record = await this.readManifest(
      {
        ...authorization,
        privacyCeiling: { version: 1, allowedCategories: ["private_cognition"] },
      },
      scope,
      scope.timelineId,
    );
    const manifest = verifyForkManifest(record, scope);
    const head = manifest.partitionHeads.find((entry) => entry.partitionId === scope.partitionId);
    if (!head) throw new BranchRefusedError("branch_partition_missing");
    if (!manifest.ruleBaseline || manifest.ruleBaseline.incomplete.includes(scope.partitionId))
      throw new BranchRefusedError("branch_base_incomplete");
    return {
      authored,
      branch: {
        packHash: manifest.pack.contentHash,
        parentCut: { timelineId: manifest.parentTimelineId, heads: manifest.partitionHeads },
        cursor: {
          coveredSequence: BigInt(head.headSequence),
          carry: manifest.ruleBaseline.carry[scope.partitionId] ?? {},
        },
        controls: manifest.ruleBaseline.controls,
        replay: async (to: bigint, packHash: string) => {
          if (packHash !== manifest.pack.contentHash)
            throw new BranchRefusedError("branch_base_mismatch");
          return this.replayPhysicalSuffix(authorization, scope, record, to, true);
        },
      },
    };
  }

  /** Inherits the pinned cognition, then perceives only the branch's own physical suffix. */
  async cognitionBaseline(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
    actorId?: string,
  ): Promise<PerceptionReplayBaseline | undefined> {
    if (
      authorization.principalId !== `system:world:${scope.worldId}` ||
      authorization.tenantId !== scope.tenantId
    )
      throw new AuthorizationRefusedError("cognition replay requires the world's system principal");
    const inherited = await withClientTransaction(this.client, { authorization }, async () =>
      asWorldOwner(this.client, authorization, scope, async () => {
        const branch = await this.client.query(
          `SELECT 1 FROM clockgrove.fork_manifests
            WHERE tenant_id=$1 AND world_id=$2 AND branch_timeline_id=$3`,
          [scope.tenantId, scope.worldId, scope.timelineId],
        );
        if (branch.rows.length === 0) return undefined;

        const rows: unknown[] = [];
        if (actorId !== undefined) {
          let after = 0n;
          for (;;) {
            const page = await this.client.query(
              `WITH ${COGNITIVE_OVERLAY_CTE}
               SELECT event_id, actor_id, event_type, schema_version, simulation_time::text,
                      privacy_class, payload, payload_hash, actor_sequence::text
                 FROM cognitive_overlay WHERE timeline_id <> $3 AND actor_id=$4
                  AND actor_sequence > $5::bigint
                  AND event_type IN ('PerceptionRecorded','EpisodeRecorded','BeliefRevised','RelationshipRevised')
                ORDER BY cognitive_overlay.actor_sequence LIMIT $6`,
              [
                scope.tenantId,
                scope.worldId,
                scope.timelineId,
                actorId,
                after.toString(),
                COGNITIVE_READ_LIMIT,
              ],
            );
            rows.push(...page.rows);
            if (page.rows.length < COGNITIVE_READ_LIMIT) break;
            after = BigInt((page.rows.at(-1) as { actor_sequence: string }).actor_sequence);
          }
        }
        return rows;
      }),
    );
    if (inherited === undefined) return undefined;
    const record = await this.systemManifest(scope, false);
    const manifest = verifyForkManifest(record, scope);
    const ports = this.ports(scope);
    const key = JSON.stringify([
      scope.tenantId,
      scope.worldId,
      scope.timelineId,
      scope.partitionId,
      record.manifestHash,
      actorId,
    ]);
    const cached =
      inheritedDeathBaseline?.key === key
        ? structuredClone(inheritedDeathBaseline.verified)
        : undefined;
    const base = cached?.base ?? (await branchBaseState(authorization, scope, record, ports));
    const head = base.base.coveredPartitionSequence;
    const perceptionSequence = BigInt(
      manifest.perceptionCursors.find((entry) => entry.partitionId === scope.partitionId)
        ?.coveredSequence ?? "0",
    );
    const deaths = new Map<string, InheritedDeath>(cached?.deaths);
    if (cached === undefined) {
      // Discover only deaths, but read their canonical envelopes before deriving any policy
      // state: an exact fork snapshot can otherwise bypass verification of the parent gap.
      let after = perceptionSequence;
      for (;;) {
        const found = await withClientTransaction(
          this.client,
          { authorization, begin: "BEGIN READ ONLY" },
          () =>
            this.client.query(
              `SELECT death.event_id, death.command_id, death.partition_sequence::text, death.event_bytes,
                ((receipt.result#>>'{projectionDelta,fromRevision}')::bigint +
                  (SELECT count(*) FROM clockgrove.events sibling
                   WHERE sibling.tenant_id=death.tenant_id AND sibling.world_id=death.world_id
                     AND sibling.timeline_id=death.timeline_id AND sibling.command_id=death.command_id
                     AND sibling.partition_id=death.partition_id
                     AND sibling.partition_sequence<=death.partition_sequence
                     AND sibling.event_type=ANY($7::text[])))::text AS source_revision
               FROM clockgrove.events death
               JOIN clockgrove.command_receipts receipt
                 ON receipt.tenant_id=death.tenant_id AND receipt.command_id=death.command_id
               WHERE (death.tenant_id,death.world_id,death.timeline_id,death.partition_id)=($1,$2,$3,$4)
                 AND death.event_type='lifecycle.died'
                 AND death.partition_sequence>$5::bigint AND death.partition_sequence<=$6::bigint
               ORDER BY death.partition_sequence LIMIT $8`,
              [
                scope.tenantId,
                scope.worldId,
                manifest.parentTimelineId,
                scope.partitionId,
                after.toString(),
                head.toString(),
                [...WORLD_KERNEL_EVENT_TYPES, ...VISITOR_REPLAYED_TYPES],
                COGNITIVE_READ_LIMIT,
              ],
            ),
        );
        const candidates = new Map<string, InheritedDeath>();
        for (const row of found.rows as {
          event_id: string;
          command_id: string;
          partition_sequence: string;
          source_revision: string;
          event_bytes: Uint8Array;
        }[]) {
          const sequence = BigInt(row.partition_sequence);
          const reader = new JournalRangeReader(
            {
              readPartitionRows: async () => ({
                head: sequence,
                eventBytes: [row.event_bytes],
              }),
              readStreamRows: async () => {
                throw new TypeError("death discovery reads only partition events");
              },
            },
            JOURNAL_EVENT_REGISTRY,
          );
          const [event] = await reader.readPartition(
            { ...scope, timelineId: manifest.parentTimelineId },
            { from: sequence, to: sequence },
          );
          if (
            event === undefined ||
            event.eventId !== row.event_id ||
            event.commandId !== row.command_id ||
            event.worldId !== scope.worldId ||
            event.type !== "lifecycle.died"
          )
            throw new JournalReadIntegrityError(
              "malformed-event",
              `${row.event_id} does not match its discovered death`,
            );
          const kernelEvent = plainValue(
            decodeCanonicalNode((event.payload as { kernelEvent: never }).kernelEvent),
          ) as Extract<WorldEvent, { type: "lifecycle.died" }>;
          candidates.set(kernelEvent.payload.objectId, {
            sequence,
            death: {
              simulationTime: Number(kernelEvent.simulationTime),
              sourceEventId: event.eventId,
              sourceRevision: Number(row.source_revision),
              commandId: event.commandId,
            },
          });
        }
        if (candidates.size > 0) {
          const owners = await withClientTransaction(this.client, { authorization }, () =>
            asWorldOwner(this.client, authorization, scope, () =>
              this.client.query(
                `WITH ${COGNITIVE_OVERLAY_CTE}
                 SELECT DISTINCT actor_id FROM cognitive_overlay
                  WHERE timeline_id <> $3 AND event_type='RelationshipRevised'
                    AND actor_id=ANY($4::text[]) AND ($5::text IS NULL OR actor_id=$5)`,
                [
                  scope.tenantId,
                  scope.worldId,
                  scope.timelineId,
                  [...candidates.keys()],
                  actorId ?? null,
                ],
              ),
            ),
          );
          for (const row of owners.rows as { actor_id: string }[])
            deaths.set(row.actor_id, candidates.get(row.actor_id)!);
        }
        if (found.rows.length < COGNITIVE_READ_LIMIT) break;
        after = BigInt((found.rows.at(-1) as { partition_sequence: string }).partition_sequence);
      }
    }
    if (cached === undefined)
      inheritedDeathBaseline = { key, verified: structuredClone({ base, deaths }) };
    const firstBranchCommand =
      deaths.size === 0
        ? undefined
        : await withClientTransaction(
            this.client,
            { authorization, begin: "BEGIN READ ONLY" },
            async () =>
              (
                await this.client.query(
                  `SELECT command_id, partition_sequence::text FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2
          AND timeline_id=$3 AND partition_id=$4 AND partition_sequence > $5::bigint
          ORDER BY events.partition_sequence LIMIT 1`,
                  [
                    scope.tenantId,
                    scope.worldId,
                    scope.timelineId,
                    scope.partitionId,
                    head.toString(),
                  ],
                )
              ).rows[0] as { command_id: string; partition_sequence: string } | undefined,
          );
    // The branch's first command authorizes its new private revisions. Provenance still
    // cites the immutable parent death; the parent's decision grants no branch write.
    if (firstBranchCommand !== undefined)
      for (const entry of deaths.values())
        entry.death = { ...entry.death, commandId: firstBranchCommand.command_id };
    const replay = (to: bigint) =>
      replayPartition(
        scope,
        { state: base.branchState, coveredPartitionSequence: head },
        to < head ? head : to,
        ports,
      );
    const drafts = inherited.map((value) => {
      const row = value as {
        event_id: string;
        actor_id: string;
        event_type: CognitiveEventDraft["type"];
        schema_version: number;
        simulation_time: string;
        privacy_class: CognitiveEventDraft["privacyClass"];
        payload: CognitiveEventDraft["payload"];
        payload_hash: CognitiveEventDraft["payloadHash"];
      };
      return {
        eventId: decodeOpaqueId(row.event_id, "EventId"),
        actorId: row.actor_id,
        type: row.event_type,
        schemaVersion: row.schema_version,
        simulationTime: BigInt(row.simulation_time),
        privacyClass: row.privacy_class,
        payload: row.payload,
        payloadHash: row.payload_hash,
      };
    });
    verifyCognitiveEvents(drafts, JOURNAL_EVENT_REGISTRY);
    return {
      parentTimelineId: manifest.parentTimelineId,
      historyAtCut: async (beliefs, touched, from) => {
        const store = new PostgreSqlPerceptionStore(this.client);
        return {
          beliefs: await store.beliefHistory(authorization, scope, beliefs, true),
          relationships: await store.relationshipHistory(
            authorization,
            scope,
            { actorIds: [], touched, from },
            true,
          ),
        };
      },
      perceptionSequence,
      ownerDeaths: (through, after) =>
        new Map(
          [...deaths]
            .filter(
              ([, { sequence }]) =>
                sequence <= through &&
                firstBranchCommand !== undefined &&
                BigInt(firstBranchCommand.partition_sequence) <= through &&
                (after === undefined || BigInt(firstBranchCommand.partition_sequence) > after),
            )
            .map(([actorId, { death }]) => [actorId, death]),
        ),
      state: base.branchState,
      coveredPartitionSequence: head,
      drafts,
      replay,
      sources: async (from, to) => {
        const suffix =
          to > head
            ? await ports.events.readPartition(scope, { from: from > head ? from : head + 1n, to })
            : [];
        return physicalSources(suffix);
      },
    };
  }

  /** Prepare commands at the immutable parent cut for a current author of this active branch. */
  async compileChangeset(
    caller: TrustedExecutionContext,
    target: RuntimeAuthorizationScope,
    value: unknown,
    catalog: BranchChangesetCatalog | (() => Promise<BranchChangesetCatalog>),
  ) {
    const { record, head, world } = await this.authoringBase(caller, target);
    const authorization = publicAuthorization(caller);
    const pinned = typeof catalog === "function" ? await catalog() : catalog;
    const declarations = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const result = await this.client.query(
          `SELECT DISTINCT ON (rule_id) event FROM (
             SELECT payload->>'ruleId' AS rule_id, payload->'kernelEvent' AS event,
                    1 AS priority, journal_position
             FROM clockgrove.events
             WHERE (tenant_id,world_id,timeline_id)=($1,$2,$3) AND event_type='rule.authored'
             UNION ALL
             SELECT e.payload->>'ruleId', e.payload->'kernelEvent', 0, e.journal_position
             FROM clockgrove.public_graph_fork_cut($1,$2,$3) cut
             JOIN clockgrove.events e ON (e.tenant_id,e.world_id,e.timeline_id,e.partition_id)=
               ($1,$2,cut.parent_timeline_id,cut.partition_id) AND e.partition_sequence<=cut.head_sequence
             WHERE e.event_type='rule.authored'
           ) effective ORDER BY rule_id, priority DESC, journal_position DESC`,
          [target.tenantId, target.worldId, target.timelineId],
        );
        return result.rows.map(
          (row) =>
            (
              decodeCanonicalNode((row as { event: CanonicalNode }).event) as {
                payload: AuthoredRuleChange;
              }
            ).payload,
        );
      },
    );
    // Admission resolves identities from recorded declarations; execution rechecks their signed
    // content under the command lock. Removed IDs stay known so their refusal is journalled.
    const schedules = new Set<string>();
    for (const declaration of declarations) {
      if (declaration.rule === null || declaration.rule.trigger.kind === "schedule")
        schedules.add(declaration.ruleId);
    }
    const plan = compileAtFork(
      value,
      { ...pinned, recordedScheduleIds: [...schedules] },
      record.manifest,
      head.partitionId,
      world,
    );
    return "commands" in plan ? { ...plan, manifestHash: record.manifestHash } : plan;
  }

  /** Prepare live commands from the authored changeset alone; branch event history is never read. */
  async preparePromotion(
    caller: TrustedExecutionContext,
    target: RuntimeAuthorizationScope,
    value: unknown,
    catalog: BranchChangesetCatalog,
    promotionId: string,
    answers: readonly PromotionAnswer[] = [],
    confirmation?: PromotionConfirmation,
    stock?: PreviewSeedStock,
    installedRules?: readonly RuleDefinition[],
    authoringDefinitions?: AuthoringDefinitions,
    packUpgrade?: PackUpgradeEvidence,
  ) {
    if (!caller.privacyCeiling.allowedCategories.includes("public_scene"))
      throw new AuthorizationRefusedError(
        "promotion preparation requires the public scene ceiling",
      );
    const { record, head, world } = await this.authoringBase(caller, target);
    if (catalog.packContentHash !== record.manifest.pack.contentHash) {
      const questionId = promotionConflictId([
        caller.tenantId,
        caller.principalId,
        target.worldId,
        target.timelineId,
        promotionId,
        record.manifestHash,
        catalog.packContentHash,
      ]);
      const questions = [
        {
          questionId,
          kind: "pack_change" as const,
          opId: "pack",
          reference: "pack.contentHash",
          before: record.manifest.pack.contentHash,
          current: catalog.packContentHash,
          choices: ["cancel_promotion" as const],
        },
      ];
      if (
        answers.length > 1 ||
        answers.some(
          (answer) => answer.questionId !== questionId || answer.choice !== "cancel_promotion",
        )
      )
        return { status: "answer_mismatch" as const, questions };
      return {
        status: answers.length ? ("cancelled" as const) : ("needs_answers" as const),
        questions,
        resolved: [],
      };
    }
    const authorization = publicAuthorization(caller);
    const scope = { ...target, timelineId: record.manifest.parentTimelineId };
    const effectiveRules = async (
      cuts: readonly { partitionId: string; headSequence: string }[],
    ) => {
      const declarations = await new PostgreSqlRuleFiringStore(this.client).authoredRulesAtCut(
        authorization,
        scope,
        cuts,
      );
      const rules = new Map((installedRules ?? []).map((rule) => [rule.id, rule]));
      for (const change of declarations) {
        if (change.rule === null) rules.delete(change.ruleId);
        else rules.set(change.ruleId, change.rule);
      }
      return [...rules.values()];
    };
    const withRules = (rules: readonly RuleDefinition[]): BranchChangesetCatalog =>
      installedRules === undefined
        ? catalog
        : {
            ...catalog,
            pack: {
              ...catalog.pack,
              rules: rules.map((rule) => rule.id),
              schedules: rules
                .filter((rule) => rule.trigger.kind === "schedule")
                .map((rule) => rule.id),
            },
          };
    const forkRules = await effectiveRules(record.manifest.partitionHeads);
    const original = compileAtFork(
      value,
      withRules(forkRules),
      record.manifest,
      head.partitionId,
      world,
    );
    if (!("commands" in original)) {
      if (
        original.status !== "refused" ||
        value === null ||
        typeof value !== "object" ||
        !("changesetId" in value) ||
        typeof value.changesetId !== "string"
      )
        return original;
      const retained = await new PostgreSqlChangesetApplications(this.client).read(
        authorization,
        { ...target, membershipId: caller.worldMembershipId! },
        value.changesetId,
      );
      if (!retained || retained.manifestHash !== record.manifestHash)
        return { status: "original_intent_mismatch" as const };
      if (retained.status !== "ready" || retained.branchStatus !== "ready")
        return {
          status: "application_not_ready" as const,
          applicationStatus:
            retained.branchStatus === "ready" ? retained.status : retained.branchStatus,
        };
      const source = retainedPromotionSource(
        value,
        retained.canonical,
        retained.changesetId,
        retained.changesetHash,
        {
          ...withRules(forkRules),
          world,
          routedPartitionId: head.partitionId,
          heads: record.manifest.partitionHeads.map((cut) => ({
            partitionId: cut.partitionId,
            revision: BigInt(cut.stateRevision),
          })),
        },
      );
      if (!source) return { status: "original_intent_mismatch" as const };
      const incompatible = compileAtFork(
        source,
        withRules(forkRules),
        record.manifest,
        head.partitionId,
        world,
      );
      if (incompatible.status !== "refused") return original;
      const live = await new PostgreSqlWorldOwnerReader(this.client).hydrate(authorization, scope);
      const liveHeads = await withClientTransaction(
        this.client,
        { authorization },
        async () =>
          (
            await this.client.query(
              `SELECT partition_id,revision::text FROM clockgrove.partition_states
          WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 ORDER BY partition_id COLLATE "C"`,
              [scope.tenantId, scope.worldId, scope.timelineId],
            )
          ).rows,
      );
      const questions = incompatible.refusals.map((refusal) => {
        const index = /^changeset\.operations\[(\d+)\](?:\.|$)/u.exec(refusal.path)?.[1];
        const opId =
          source.operations[index === undefined ? 0 : Number(index)]?.opId ??
          source.operations[0]?.opId ??
          "changeset";
        return {
          kind: promotionRefusalKind(refusal.code),
          reference: refusal.path,
          before: null,
          current: refusal,
          opId,
          choices: ["cancel_promotion" as const],
          questionId: promotionConflictId([
            promotionId,
            caller.principalId,
            record.manifestHash,
            retained.changesetHash,
            live.revision,
            liveHeads,
            refusal,
          ]),
        };
      });
      if (
        answers.length !== new Set(answers.map((answer) => answer.questionId)).size ||
        answers.some(
          (answer) =>
            answer.choice !== "cancel_promotion" ||
            !questions.some((q) => q.questionId === answer.questionId),
        )
      )
        return { status: "answer_mismatch" as const, questions };
      return {
        status: answers.length ? ("cancelled" as const) : ("needs_answers" as const),
        questions,
        resolved: [],
      };
    }
    const stored = await new PostgreSqlChangesetApplications(this.client).read(
      authorization,
      { ...target, membershipId: caller.worldMembershipId! },
      original.changeset.changesetId,
    );
    if (
      stored?.changesetHash !== original.changesetHash ||
      stored.manifestHash !== record.manifestHash
    )
      return { status: "original_intent_mismatch" as const };
    if (stored.branchStatus !== "ready" || stored.status !== "ready")
      return {
        status: "application_not_ready" as const,
        applicationStatus: stored.branchStatus === "ready" ? stored.status : stored.branchStatus,
      };
    const current = await new PostgreSqlWorldOwnerReader(this.client).hydrate(authorization, scope);
    if (current.packContentHash !== record.manifest.pack.contentHash) {
      const questionId = promotionConflictId([
        caller.tenantId,
        caller.principalId,
        scope.worldId,
        scope.timelineId,
        target.timelineId,
        promotionId,
        original.changesetHash,
        current.packContentHash,
      ]);
      const questions = [
        {
          questionId,
          kind: "pack_change" as const,
          opId: original.changeset.operations[0]?.opId ?? "pack",
          reference: "pack.contentHash",
          before: record.manifest.pack.contentHash,
          current: current.packContentHash,
          choices: ["cancel_promotion" as const],
        },
      ];
      if (
        answers.length > 1 ||
        answers.some(
          (answer) => answer.questionId !== questionId || answer.choice !== "cancel_promotion",
        )
      )
        return { status: "answer_mismatch" as const, questions };
      return {
        status: answers.length ? ("cancelled" as const) : ("needs_answers" as const),
        questions,
        resolved: [],
      };
    }
    // Revisions are immutable. Match the hydrated target to this single vector read. A concurrent
    // target advance invalidates preparation; a later advance invalidates its confirmation.
    const { heads, ruleCuts } = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const result = await this.client.query(
          `SELECT s.partition_id, s.revision::text AS revision,
          s.covered_head_sequence::text AS head_sequence FROM clockgrove.partition_states s
        JOIN clockgrove.timelines t USING(tenant_id,world_id,timeline_id)
        WHERE s.tenant_id=$1 AND s.world_id=$2 AND s.timeline_id=$3 AND t.kind='live' AND t.state='active'
        ORDER BY s.partition_id COLLATE "C"`,
          [scope.tenantId, scope.worldId, scope.timelineId],
        );
        const rows = result.rows as Array<{
          partition_id: string;
          revision: string;
          head_sequence: string;
        }>;
        return {
          heads: rows.map((row) => ({
            partitionId: row.partition_id,
            revision: BigInt(row.revision),
          })),
          ruleCuts: rows.map((row) => ({
            partitionId: row.partition_id,
            headSequence: row.head_sequence,
          })),
        };
      },
    );
    if (
      current.partitionId !== head.partitionId ||
      heads.find((item) => item.partitionId === head.partitionId)?.revision !== current.revision
    )
      return { status: "live_head_moved" as const };
    const currentRules = await effectiveRules(ruleCuts);
    const promotion = preparePhysicalPromotion(
      promotionId,
      caller.principalId,
      original,
      world,
      {
        ...withRules(currentRules),
        world: current.document.state,
        routedPartitionId: head.partitionId,
        heads,
      },
      answers,
      confirmation,
      stock,
      { fork: forkRules, current: currentRules },
      authoringDefinitions,
      stored.commandPermission,
      packUpgrade,
    );
    return "commands" in promotion
      ? { ...promotion, manifestHash: record.manifestHash }
      : promotion;
  }

  /** Reuse verified parent snapshots without reading later live state or the edited branch suffix. */
  async retainedExperimentManifests(
    caller: TrustedExecutionContext,
    target: RuntimeAuthorizationScope,
    manifestHash: string,
    requests: readonly [ForkRequest, ForkRequest],
  ): Promise<readonly [ForkManifest, ForkManifest]> {
    const record = await this.authoringManifest(caller, target, "retained-experiment");
    const { manifest } = record;
    if (record.manifestHash !== manifestHash) throw new BranchRefusedError("branch_base_mismatch");
    const authorization = publicAuthorization(caller);
    const ports = this.ports(target);
    const documents = new Map<ForkPartitionHead["partitionId"], PartitionStateDocument>();
    for (const head of manifest.partitionHeads) {
      const base = await branchBaseState(
        authorization,
        { ...target, spaceId: head.spaceId, partitionId: head.partitionId },
        record,
        ports,
        { requireExactSnapshot: true },
      );
      if (!base.resumable) throw new BranchRefusedError("branch_base_incomplete");
      documents.set(head.partitionId, base.resumable);
    }
    const addressed = (request: ForkRequest): ForkManifest => {
      const id = branchTimelineId(request);
      if (
        request.parentTimelineId !== manifest.parentTimelineId ||
        request.worldId !== manifest.worldId ||
        request.tenantId !== manifest.tenantId
      )
        throw new BranchRefusedError("branch_base_mismatch");
      const hashes = new Map<ForkPartitionHead["partitionId"], string>();
      const partitionHeads = manifest.partitionHeads.map((head) => {
        const document = documents.get(head.partitionId);
        if (!document) throw new BranchRefusedError("branch_base_incomplete");
        const next = readdressBranchDocument(
          document,
          { ...target, partitionId: head.statePartitionId },
          id,
        );
        hashes.set(head.partitionId, scheduleQueueHash(next.schedules));
        return { ...head, branchStateHash: worldStateHash(next.state) };
      });
      const scheduleHashes = manifest.scheduleHashes.map((queue) => {
        const hash = hashes.get(queue.partitionId);
        if (!hash || queue.readSeed) throw new BranchRefusedError("branch_base_incomplete");
        return { ...queue, branchSchedulesHash: hash };
      });
      return {
        ...manifest,
        branchTimelineId: id,
        forkRequestId: request.forkRequestId,
        partitionHeads,
        scheduleHashes,
      };
    };
    return [addressed(requests[0]), addressed(requests[1])];
  }

  private async authoringManifest(
    caller: TrustedExecutionContext,
    target: RuntimeAuthorizationScope,
    purpose: "changeset" | "retained-experiment" = "changeset",
  ) {
    if (
      caller.tenantId !== target.tenantId ||
      caller.worldId !== target.worldId ||
      !caller.timelineId ||
      caller.timelineId === target.timelineId ||
      caller.spaceId !== target.spaceId ||
      !caller.worldMembershipId ||
      !caller.grants.some((grant) => grant === "runtime:world-author")
    )
      throw new AuthorizationRefusedError(
        "branch changeset preparation requires current author authority",
      );
    const mayAuthor = await withClientTransaction(
      this.client,
      {
        authorization: purpose === "retained-experiment" ? caller : publicAuthorization(caller),
        begin: "BEGIN READ ONLY",
      },
      async () => {
        if (purpose === "retained-experiment") {
          const access = await this.client.query(
            "SELECT 1 FROM clockgrove.preview_comparison_access($1,$2,$3,$4,$5,$6) WHERE private_evidence AND public_evidence",
            [
              target.tenantId,
              target.worldId,
              caller.timelineId,
              target.spaceId,
              caller.worldMembershipId,
              target.timelineId,
            ],
          );
          return access.rows.length === 1;
        }
        const result = await this.client.query(
          "SELECT clockgrove.changeset_author($1,$2,$3,$4,$5) AS allowed",
          [
            target.tenantId,
            target.worldId,
            target.timelineId,
            target.spaceId,
            caller.worldMembershipId,
          ],
        );
        return (result.rows[0] as { allowed: boolean }).allowed;
      },
    );
    if (!mayAuthor)
      throw new AuthorizationRefusedError(
        "branch changeset preparation requires current author authority",
      );
    const record = await this.systemManifest(target, true);
    if (record.manifest.parentTimelineId !== caller.timelineId)
      throw new BranchRefusedError("branch_base_mismatch");
    return record;
  }

  private async authoringBase(caller: TrustedExecutionContext, target: RuntimeAuthorizationScope) {
    const record = await this.authoringManifest(caller, target);
    const head = this.partitionHead(record, target);
    const authorization = publicAuthorization(caller);
    const base = await branchBaseState(
      authorization,
      { ...target, partitionId: head.partitionId },
      record,
      this.ports(target),
    );
    return { record, head, world: base.base.state };
  }

  /** A denied live membership is audited even when its caller cannot compile the private cut. */
  async admitChangeset(
    caller: TrustedExecutionContext,
    target: RuntimeAuthorizationScope,
    value: unknown,
    catalog: BranchChangesetCatalog | (() => Promise<BranchChangesetCatalog>),
  ) {
    const store = new PostgreSqlChangesetApplications(this.client);
    const scope = { ...target, membershipId: caller.worldMembershipId ?? "" };
    let plan: Awaited<ReturnType<typeof this.compileChangeset>>;
    try {
      plan = await this.compileChangeset(caller, target, value, catalog);
    } catch (error) {
      if (!(error instanceof AuthorizationRefusedError)) throw error;
      await store.admit(caller, scope);
      return { status: "authority_refused" as const };
    }
    if (!("commands" in plan)) return plan;
    const declaration = changesetApplicationDeclaration(plan, plan.manifestHash);
    const admission = await store.admit(caller, scope, declaration);
    return admission === "registered" || admission === "existing"
      ? { ...plan, admission }
      : { status: admission };
  }

  /** Read an untouched partition at its pinned cut. The manifest and its private members never leave this adapter. */
  async readBase(
    caller: RuntimeAuthorizationContext,
    target: RuntimeAuthorizationScope,
  ): Promise<HydratedWorldOwner | undefined> {
    const verified = await this.verifiedBase(caller, target, true);
    if (!verified) return undefined;
    const { base, record, head } = verified;
    const schedule = record.manifest.scheduleHashes.find(
      (entry) => entry.partitionId === head.partitionId,
    );
    const seed = schedule?.readSeed;
    const streamId = seed?.streamId ?? base.snapshot?.streamId;
    const document = forkReadDocument(base, schedule);
    if (!streamId || !document) throw new BranchRefusedError("branch_base_incomplete");
    const { packId, packVersion, contentHash } = record.manifest.pack;
    return {
      physicalBranch: true,
      clockPolicy: decodeTimelineClockPolicy(decodeCanonicalNode(this.forkClock(record, head))),
      partitionId: head.partitionId,
      spaceId: head.spaceId,
      streamId,
      routingEpoch: BigInt(head.routingEpoch),
      coveredHeadSequence: BigInt(head.headSequence),
      revision: document.state.revision,
      document,
      schedules: encodePartitionState(document).schedules,
      packId,
      packVersion,
      packContentHash: contentHash,
    };
  }

  /** History retains its original author and envelope; only its public prefix through this cut is inherited. */
  async readHistoryCut(caller: RuntimeAuthorizationContext, target: RuntimeAuthorizationScope) {
    const cut = await this.readableCut(caller, target, false);
    if (!cut) return undefined;
    verifyForkManifest(cut.record, target);
    return {
      partitionId: cut.head.partitionId,
      partitionHeads: cut.record.manifest.partitionHeads,
      parentTimelineId: cut.record.manifest.parentTimelineId,
      coveredPartitionSequence: BigInt(cut.head.headSequence),
      packId: cut.record.manifest.pack.packId,
      packVersion: cut.record.manifest.pack.packVersion,
      packContentHash: cut.record.manifest.pack.contentHash,
      scope: target,
      principalId: caller.principalId,
      pendingSchedules: async (
        entry:
          | Pick<InspectedSchedule, "scheduleId" | "idempotencyKey">
          | { readonly commandId: CommandId },
      ): Promise<readonly InspectedSchedule[]> => {
        const queue = cut.record.manifest.scheduleHashes.find(
          (item) => item.partitionId === cut.head.partitionId,
        );
        if (!queue) throw new BranchRefusedError("branch_base_mismatch");
        const origins = queue.origins.filter((item) =>
          "commandId" in entry
            ? item.commandId === entry.commandId
            : item.scheduleId === entry.scheduleId && item.idempotencyKey === entry.idempotencyKey,
        );
        if (!origins.length) return [];
        const base = await branchBaseState(
          cut.authorization,
          { ...target, partitionId: cut.head.partitionId },
          cut.record,
          this.ports(target),
        );
        const document = forkReadDocument(base, queue);
        if (!document) throw new BranchRefusedError("branch_base_incomplete");
        const byId = new Map(document.schedules.map((item) => [String(item.id), item]));
        return origins.map((origin) => {
          const item = byId.get(origin.scheduleId);
          if (!item || item.idempotencyKey !== origin.idempotencyKey)
            throw new BranchRefusedError("branch_base_mismatch");
          return {
            scheduleId: item.id,
            idempotencyKey: item.idempotencyKey,
            kind: item.kind,
            dueAt: item.dueAt,
            status: "pending",
            scheduledBy: decodeOpaqueId(origin.commandId, "CommandId"),
          };
        });
      },
    };
  }

  /** Replay starts at the immutable fork head, even after the branch has committed a suffix or been archived. */
  async readHistoryStart(caller: RuntimeAuthorizationContext, target: RuntimeAuthorizationScope) {
    const verified = await this.verifiedBase(caller, target, false);
    if (!verified) return undefined;
    const { base, head, record } = verified;
    return {
      state: base.branchState,
      coveredPartitionSequence: BigInt(head.headSequence),
      ...(base.snapshot ? { snapshotId: base.snapshot.snapshotId } : {}),
      packContentHash: record.manifest.pack.contentHash,
    };
  }

  private async verifiedBase(
    caller: RuntimeAuthorizationContext,
    target: RuntimeAuthorizationScope,
    active: boolean,
  ) {
    const cut = await this.readableCut(caller, target, active);
    if (!cut) return undefined;
    const { record, head, authorization } = cut;
    const base = await branchBaseState(
      authorization,
      { ...target, partitionId: head.partitionId },
      record,
      this.ports(target),
    );
    return { record, head, base };
  }

  private async readableCut(
    caller: RuntimeAuthorizationContext,
    target: RuntimeAuthorizationScope,
    active: boolean,
  ) {
    if (
      caller.tenantId !== target.tenantId ||
      !caller.privacyCeiling.allowedCategories.includes("public_scene")
    )
      return undefined;
    const authorization = {
      ...caller,
      privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
    };
    const member = await withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const { rows } = await this.client.query(
          `SELECT (clockgrove.physical_branch_member($1,$2,$3,$4,$5)->'grants')
           ?| ARRAY['runtime:world-observe','runtime:world-inspect'] AS may_read`,
          [target.tenantId, target.worldId, target.timelineId, target.spaceId, caller.principalId],
        );
        return (rows[0] as { may_read: boolean | null }).may_read === true;
      },
    );
    if (!member) return undefined;
    const record = await this.systemManifest(target, active);
    const head = this.partitionHead(record, target);
    return { record, head, authorization };
  }

  private systemManifest(target: Omit<WorldPartitionScope, "partitionId">, active: boolean) {
    return this.readManifest(
      {
        tenantId: target.tenantId,
        principalId: decodeOpaqueId(`system:world:${target.worldId}`, "PrincipalId"),
        privacyCeiling: { version: 1, allowedCategories: ["private_cognition"] },
      },
      target,
      target.timelineId,
      active,
    );
  }

  private partitionHead(
    record: BranchManifestRecord,
    target: { spaceId: WorldOwnerRoute["spaceId"]; partitionId?: WorldOwnerRoute["partitionId"] },
  ) {
    const heads = record.manifest.partitionHeads.filter(
      (head) =>
        head.spaceId === target.spaceId &&
        (target.partitionId === undefined || target.partitionId === head.partitionId),
    );
    if (heads.length !== 1) throw new BranchRefusedError("branch_partition_missing");
    return heads[0]!;
  }

  private forkClock(record: BranchManifestRecord, head: ForkPartitionHead) {
    const clock = record.manifest.policyVersions.clockPolicies.find(
      (entry) => entry.partitionId === head.partitionId,
    );
    if (!clock) throw new BranchRefusedError("branch_base_mismatch");
    return clock.policy;
  }

  /**
   * Copies only the addressed partition on its first authorized write. The caller is already
   * authenticated against the branch's pinned membership. A fork manifest is private, so only the internal lookup
   * uses this world's system principal; the write is attributed to the caller.
   */
  async materialize(
    context: TrustedExecutionContext,
    target: Omit<WorldPartitionScope, "partitionId"> &
      Partial<Pick<WorldPartitionScope, "partitionId">>,
    requiredGrant = "runtime:world-command",
    changeset?: {
      readonly id: string;
      readonly command: Parameters<PostgreSqlChangesetApplications["authorizeStep"]>[2];
    },
  ): Promise<WorldOwnerRoute> {
    if (
      context.tenantId !== target.tenantId ||
      context.worldId !== target.worldId ||
      context.timelineId === undefined ||
      (changeset
        ? context.timelineId === target.timelineId || requiredGrant !== "runtime:world-author"
        : context.timelineId !== target.timelineId) ||
      context.spaceId === undefined ||
      context.worldMembershipId === undefined ||
      !context.grants.some((grant) => grant === requiredGrant) ||
      !context.privacyCeiling.allowedCategories.includes("public_scene")
    )
      throw new AuthorizationRefusedError(
        "branch materialization needs scoped physical command authority",
      );

    const authorization = publicAuthorization(context);
    const spaceId = context.spaceId;
    const membershipId = context.worldMembershipId;
    const checkMembership = async () => {
      if (changeset) {
        const allowed = await new PostgreSqlChangesetApplications(this.client).authorizeStep(
          { ...target, spaceId, membershipId },
          changeset.id,
          changeset.command,
        );
        if (!allowed)
          throw new AuthorizationRefusedError("registered changeset operation required");
        return;
      }
      const { rows } = await this.client.query(
        `SELECT clockgrove.physical_branch_member($1,$2,$3,$4,$5) AS facts`,
        [target.tenantId, target.worldId, target.timelineId, context.spaceId, context.principalId],
      );
      const facts = (
        rows[0] as { facts: { membership: string; persona: string; grants: string[] } | null }
      ).facts;
      if (
        !facts ||
        facts.membership !== context.worldMembershipId ||
        facts.persona !== context.personaId ||
        !facts.grants.includes(requiredGrant)
      )
        throw new AuthorizationRefusedError("fork participation required");
    };
    await withClientTransaction(
      this.client,
      { authorization, ...(changeset ? {} : { begin: "BEGIN READ ONLY" as const }) },
      checkMembership,
    );
    const record = await this.systemManifest(target, true);
    if (changeset && record.manifest.parentTimelineId !== context.timelineId)
      throw new AuthorizationRefusedError("current parent author required");
    const scope = {
      ...target,
      partitionId: this.partitionHead(record, { ...target, spaceId }).partitionId,
    };
    if (
      !record.manifest.ruleBaseline ||
      record.manifest.ruleBaseline.incomplete.includes(scope.partitionId)
    )
      throw new BranchRefusedError("branch_base_incomplete");
    const parentTimelineId = record.manifest.parentTimelineId;
    const partition = { ...scope, spaceId };
    verifyForkManifest(record, scope);
    const installed = await withClientTransaction(this.client, { authorization }, async () => {
      const route = await this.lockBranchRoute(scope, parentTimelineId, spaceId);
      await checkMembership();
      return route;
    });
    if (installed) return installed;
    const { head, snapshot, resumable } = await branchBaseState(
      authorization,
      partition,
      record,
      this.ports(scope),
      { requireExactSnapshot: true },
    );
    if (snapshot === undefined || resumable === undefined)
      throw new BranchRefusedError("branch_base_incomplete");
    const stored = encodePartitionState(resumable);
    const queue = record.manifest.scheduleHashes.find(
      (entry) => entry.partitionId === scope.partitionId,
    );
    if (queue === undefined) throw new BranchRefusedError("branch_base_mismatch");
    const bySchedule = new Map(queue.origins.map((origin) => [origin.scheduleId, origin]));
    if (bySchedule.size !== queue.origins.length || bySchedule.size !== stored.schedules.length)
      throw new BranchRefusedError("branch_base_mismatch");
    const schedules = stored.schedules.map((schedule) => {
      const origin = bySchedule.get(schedule.scheduleId);
      if (origin === undefined || origin.idempotencyKey !== schedule.idempotencyKey)
        throw new BranchRefusedError("branch_base_mismatch");
      return { ...schedule, scheduledByCommandId: decodeOpaqueId(origin.commandId, "CommandId") };
    });

    const clock = this.forkClock(record, head);
    return withClientTransaction(this.client, { authorization }, async () => {
      const existing = await this.lockBranchRoute(scope, parentTimelineId, head.spaceId);
      await checkMembership();
      if (existing !== undefined) return existing;
      if (!(await admitPreviewActivity(this.client, scope)))
        throw new BranchRefusedError("branch_stopped");
      return this.insertPartition(scope, head, snapshot, stored, schedules, clock);
    });
  }

  private readManifest(
    authorization: RuntimeAuthorizationContext,
    scope: Omit<WorldPartitionScope, "partitionId">,
    callerTimeline: TimelineId,
    requireActive = false,
  ): Promise<BranchManifestRecord> {
    return withClientTransaction(
      this.client,
      { authorization, begin: "BEGIN READ ONLY" },
      async () => {
        const { rows } = await this.client.query(
          `SELECT cut.manifest, cut.manifest_hash, branch.parent_timeline_id, branch.state
             FROM clockgrove.timelines AS branch
             LEFT JOIN clockgrove.fork_manifests AS cut ON
               cut.tenant_id = branch.tenant_id AND cut.world_id = branch.world_id
                 AND cut.branch_timeline_id = branch.timeline_id
            WHERE branch.tenant_id = $1 AND branch.world_id = $2
              AND branch.timeline_id = $3 AND branch.kind = 'branch' AND branch.retired_at IS NULL
              AND $4 IN (branch.timeline_id, branch.parent_timeline_id)`,
          [scope.tenantId, scope.worldId, scope.timelineId, callerTimeline],
        );
        const row = rows[0] as
          | {
              manifest: ForkManifest | null;
              manifest_hash: string | null;
              parent_timeline_id: string;
              state: string;
            }
          | undefined;
        if (row === undefined) throw new BranchRefusedError("timeline_missing");
        if (requireActive && row.state !== "active")
          throw new BranchRefusedError("branch_archived");
        if (row.manifest === null || row.manifest_hash === null)
          throw new BranchRefusedError("timeline_missing");
        if (row.parent_timeline_id !== row.manifest.parentTimelineId)
          throw new BranchRefusedError("manifest_hash_mismatch");
        return { manifest: row.manifest, manifestHash: row.manifest_hash };
      },
    );
  }

  /** Archive and every first write share this branch-row fence. Called in the write transaction. */
  private async lockBranchRoute(
    scope: WorldPartitionScope,
    parentTimelineId: TimelineId,
    spaceId: WorldOwnerRoute["spaceId"],
  ): Promise<WorldOwnerRoute | undefined> {
    const { rows: branches } = await this.client.query(
      `SELECT branch.state FROM clockgrove.timelines AS branch
        WHERE branch.tenant_id = $1 AND branch.world_id = $2 AND branch.timeline_id = $3
          AND branch.kind = 'branch' AND branch.parent_timeline_id = $4 AND branch.retired_at IS NULL
        FOR NO KEY UPDATE`,
      [scope.tenantId, scope.worldId, scope.timelineId, parentTimelineId],
    );
    const branch = branches[0] as { state: string } | undefined;
    if (branch === undefined) throw new BranchRefusedError("timeline_missing");
    if (branch.state !== "active") throw new BranchRefusedError("branch_archived");
    // A fresh statement sees the partition installed by a concurrent holder of the branch lock.
    const { rows } = await this.client.query(
      `SELECT head.space_id, head.routing_epoch::text, stream.stream_id,
              state.partition_id AS state_partition
         FROM clockgrove.timeline_partitions AS head
         LEFT JOIN clockgrove.streams AS stream
           USING (tenant_id, world_id, timeline_id, partition_id, space_id)
         LEFT JOIN clockgrove.partition_states AS state
           USING (tenant_id, world_id, timeline_id, partition_id, space_id)
        WHERE head.tenant_id = $1 AND head.world_id = $2 AND head.timeline_id = $3
          AND head.partition_id = $4`,
      [scope.tenantId, scope.worldId, scope.timelineId, scope.partitionId],
    );
    const row = rows[0] as
      | {
          space_id: string;
          routing_epoch: string;
          stream_id: string | null;
          state_partition: string | null;
        }
      | undefined;
    if (row === undefined) return undefined;
    if (row.space_id !== spaceId) throw new BranchRefusedError("branch_partition_missing");
    if (rows.length !== 1 || row.stream_id === null || row.state_partition !== scope.partitionId)
      throw new BranchRefusedError("branch_base_mismatch");
    return {
      partitionId: scope.partitionId,
      spaceId,
      streamId: decodeOpaqueId(row.stream_id, "StreamId"),
      routingEpoch: BigInt(row.routing_epoch),
    };
  }

  private async insertPartition(
    scope: WorldPartitionScope,
    head: ForkPartitionHead,
    snapshot: SnapshotRef,
    stored: EncodedPartitionState,
    schedules: Parameters<typeof insertInitialSchedules>[2],
    clockPolicy: CanonicalNode,
  ): Promise<WorldOwnerRoute> {
    const key = [scope.tenantId, scope.worldId, scope.timelineId, head.partitionId, head.spaceId];
    await this.client.query(
      `INSERT INTO clockgrove.timeline_partitions (
         tenant_id, world_id, timeline_id, partition_id, space_id, routing_epoch, head_sequence
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [...key, head.routingEpoch, head.headSequence],
    );
    await this.client.query(
      `INSERT INTO clockgrove.streams (
         tenant_id, world_id, timeline_id, partition_id, space_id, stream_id, current_sequence
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [...key, snapshot.streamId, snapshot.coveredStreamSequence.toString()],
    );
    await this.client.query(
      `INSERT INTO clockgrove.partition_states (
         tenant_id, world_id, timeline_id, partition_id, space_id, revision, covered_head_sequence,
         simulation_time, document_version, document, document_hash, state_hash,
         fork_head_sequence, fork_clock_policy, clock_policy
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $7, $13::jsonb, $13::jsonb)`,
      [
        ...key,
        stored.revision.toString(),
        head.headSequence,
        stored.simulationTime.toString(),
        stored.documentVersion,
        JSON.stringify(stored.document),
        stored.documentHash,
        stored.stateHash,
        JSON.stringify(clockPolicy),
      ],
    );
    await insertStateRows(this.client, { ...scope, partitionId: head.partitionId }, stored.rows);
    await insertInitialSchedules(this.client, { ...scope, spaceId: head.spaceId }, schedules);
    return {
      partitionId: head.partitionId,
      spaceId: head.spaceId,
      streamId: snapshot.streamId,
      routingEpoch: BigInt(head.routingEpoch),
    };
  }

  private async replayPhysicalSuffix(
    authorization: RuntimeAuthorizationContext,
    scope: WorldPartitionScope,
    record: BranchManifestRecord,
    to: bigint,
    ruleReplay = false,
  ) {
    const ports = this.ports(scope);
    const base = await branchBaseState(authorization, scope, record, ports, {
      requireExactSnapshot: true,
    });
    return replayPartition(
      scope,
      { state: base.branchState, coveredPartitionSequence: base.base.coveredPartitionSequence },
      to,
      ruleReplay
        ? {
            ...ports,
            events: new PostgreSqlRuleReplayReader(this.client, authorization, scope.worldId),
          }
        : ports,
    );
  }

  /**
   * A visitor's private evidence is part of the state a branch starts from, so the world's own system
   * principal folds the journal, as it reads the manifest. The caller's rights are checked before.
   */
  private ports({
    tenantId,
    worldId,
  }: Pick<WorldPartitionScope, "tenantId" | "worldId">): BranchReplayPorts {
    return {
      ...this.replayPorts,
      snapshots: new PostgreSqlSnapshotStore(this.client, "fork-base"),
      birth: new PostgreSqlWorldProvisioningStore(this.client),
      events: new PostgreSqlRuleReplayReader(
        this.client,
        {
          tenantId,
          principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
          privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
        },
        worldId,
        "recovery",
      ),
    };
  }
}

/** The manifest is private, while these state reads and writes are physical only. */
function publicAuthorization(context: TrustedExecutionContext): RuntimeAuthorizationContext {
  return { ...context, privacyCeiling: { version: 1, allowedCategories: ["public_scene"] } };
}

/** An incomplete cut can retain its physical queue separately from its older snapshot. */
function forkReadDocument(
  base: BranchBaseState,
  schedule: ForkScheduleHash | undefined,
): PartitionStateDocument | undefined {
  if (base.resumable || !schedule?.readSeed) return base.resumable;
  const queue = decodeCanonicalNode(schedule.readSeed.schedules);
  if (!Array.isArray(queue) || scheduleQueueHash(queue) !== schedule.branchSchedulesHash)
    throw new BranchRefusedError("branch_base_mismatch");
  return {
    state: base.branchState,
    schedules: queue as PartitionStateDocument["schedules"],
    randomState: schedule.readSeed.randomState,
  };
}
