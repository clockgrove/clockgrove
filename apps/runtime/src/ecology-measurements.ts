import {
  BranchRefusedError,
  isSnapshotCompatible,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  loadPartitionSnapshot,
  type RuntimeAuthorizationContext,
  type RuntimeAuthorizationScope,
  replayPartition,
  replayToSequence,
  snapshotCompatibility,
  type WorldPartitionScope,
} from "@clockgrove/application";
import { shelterMatches } from "@clockgrove/domain";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  PostgreSqlObjectHistoryReader,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";

export interface EcologyMeasurementWindow {
  readonly fromSimulationTime: bigint;
  readonly throughSequence: bigint;
  readonly packHash: string;
}

/** Operational counters are deliberately absent: missing measurements must not become zero. */
export interface PhysicalEcologyMeasurements {
  readonly population: number;
  readonly foodAvailability: number;
  readonly averageUnmetNeeds: number;
  readonly shelterUse: number;
  readonly eventVolume: number;
  /** Canonical journal bytes appended in this simulation window, excluding other storage. */
  readonly storageGrowth: number;
}

function safeCount(value: bigint): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0)
    throw new RangeError("ecology measurement exceeds nonnegative safe integer range");
  return number;
}

/** Read a reproducible partition cut; later commits cannot change the sampled physical state. */
export async function readEcologyMeasurements(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope & { readonly spaceId?: RuntimeAuthorizationScope["spaceId"] },
  window: EcologyMeasurementWindow,
): Promise<PhysicalEcologyMeasurements> {
  if (window.throughSequence < 0n || window.fromSimulationTime < 0n)
    throw new RangeError("ecology window requires a nonnegative cut and start");
  const ports = {
    events: new JournalRangeReader(
      new PostgreSqlJournalRangeSource(client, authorization),
      JOURNAL_EVENT_REGISTRY,
    ),
    snapshots: new PostgreSqlSnapshotStore(client),
    artifacts: new PostgreSqlArtifactStore(client),
    birth: new PostgreSqlWorldProvisioningStore(client),
    decodeResource,
  };
  const branches = new PostgreSqlBranchTimelines(client, ports);
  const branchScope =
    scope.spaceId === undefined ? undefined : { ...scope, spaceId: scope.spaceId };
  const cut = branchScope && (await branches.readHistoryCut(authorization, branchScope));
  if (
    cut &&
    (cut.partitionId !== scope.partitionId ||
      cut.packContentHash !== window.packHash ||
      window.throughSequence < cut.coveredPartitionSequence)
  )
    throw new BranchRefusedError("branch_base_mismatch");
  // Snapshots can cover events the caller cannot read; validate the entire cut separately.
  if (window.throughSequence > 0n)
    await new PostgreSqlObjectHistoryReader(client, cut || undefined).readRange(
      authorization,
      scope,
      1n,
      window.throughSequence,
    );
  let replay;
  if (cut && branchScope) {
    const base = await branches.readHistoryStart(authorization, branchScope);
    if (
      !base ||
      base.packContentHash !== window.packHash ||
      base.coveredPartitionSequence !== cut.coveredPartitionSequence
    )
      throw new BranchRefusedError("branch_base_mismatch");
    const ref = (await ports.snapshots.list(authorization, scope, window.throughSequence)).findLast(
      (ref) =>
        ref.coveredPartitionSequence > base.coveredPartitionSequence &&
        isSnapshotCompatible(ref.compatibility, snapshotCompatibility(window.packHash)),
    );
    const start = ref
      ? {
          state: (await loadPartitionSnapshot(authorization, ref, window.packHash, ports)).document
            .state,
          coveredPartitionSequence: ref.coveredPartitionSequence,
          snapshotId: ref.snapshotId,
        }
      : base;
    replay = await replayPartition(scope, start, window.throughSequence, ports);
  } else
    replay = await replayToSequence(
      authorization,
      scope,
      window.throughSequence,
      window.packHash,
      ports,
    );
  const state = replay.state;
  if (window.fromSimulationTime >= state.simulationTime)
    throw new RangeError("ecology window must end after its start");
  const dead = new Set(
    state.lifecycle?.entries.filter((entry) => entry.death !== null).map((entry) => entry.objectId),
  );
  const actors = state.entities.filter(
    (entity) => entity.needs !== undefined && !dead.has(entity.objectId),
  );
  const thirst = new Map(state.wellbeing?.entries.map((entry) => [entry.objectId, entry.thirst]));
  let unmet = 0n;
  let needCount = 0n;
  let sheltered = 0n;
  for (const actor of actors) {
    unmet += BigInt(actor.needs!.hunger + actor.needs!.wetness);
    needCount += 2n;
    const value = thirst.get(actor.objectId);
    if (value !== undefined) {
      unmet += BigInt(value);
      needCount += 1n;
    }
    if (state.entities.some((shelter) => shelterMatches(actor, shelter))) sheltered += 1n;
  }
  const food = state.entities.reduce(
    (sum, entity) =>
      sum + (entity.resource?.kind === "food" ? BigInt(entity.resource.quantity) : 0n),
    0n,
  );
  const journal = await withClientTransaction(client, { authorization }, async () => {
    const result = await client.query(
      `SELECT count(*)::text AS events, coalesce(sum(octet_length(event_bytes)), 0)::text AS bytes
         FROM clockgrove.events
        WHERE tenant_id = $1 AND world_id = $2 AND timeline_id = $3 AND partition_id = $4
          AND partition_sequence <= $5 AND simulation_time > $6 AND simulation_time <= $7`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.partitionId,
        window.throughSequence.toString(),
        window.fromSimulationTime.toString(),
        state.simulationTime.toString(),
      ],
    );
    const row = result.rows[0] as { events: string; bytes: string };
    return { events: safeCount(BigInt(row.events)), bytes: safeCount(BigInt(row.bytes)) };
  });
  return Object.freeze({
    population: actors.length,
    foodAvailability: safeCount(food),
    averageUnmetNeeds: needCount === 0n ? 0 : safeCount(unmet / needCount),
    shelterUse: actors.length === 0 ? 0 : safeCount((sheltered * 10000n) / BigInt(actors.length)),
    eventVolume: journal.events,
    storageGrowth: journal.bytes,
  });
}
