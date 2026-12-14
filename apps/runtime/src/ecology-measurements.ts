import {
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  JournalReadIntegrityError,
  type PartitionScope,
  type RuntimeAuthorizationContext,
  replayPartition,
  replayToSequence,
  type SequenceRange,
  type StoredEvent,
  type WorldPartitionScope,
} from "@clockgrove/application";
import { shelterMatches, type WorldState } from "@clockgrove/domain";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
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

/**
 * A partition cut a read verified: the replayed state at `throughSequence` and the event there. A
 * later read that names it validates and replays only the events after it, chained to that event.
 * Only cuts `readEcologyCut` returned are accepted; a copy or a hand-built cut is refused.
 */
export interface VerifiedEcologyCut {
  readonly scope: WorldPartitionScope;
  /** The reader's tenant, principal and privacy ceiling: another reader cannot reuse the cut. */
  readonly reader: string;
  readonly packHash: string;
  readonly throughSequence: bigint;
  /** The verified event at `throughSequence`; absent for the empty cut. */
  readonly anchor?: { readonly eventId: string; readonly payloadHash: string };
  /** The latest simulation time of any event through `throughSequence`; absent for the empty cut. */
  readonly latestEventTime?: bigint;
  readonly state: WorldState;
}

/** The cuts this module returned; a later read accepts no other. */
const verifiedCuts = new WeakSet<VerifiedEcologyCut>();

/** A journal reader that also keeps the latest simulation time of the events it returns. */
class TimedRangeReader extends JournalRangeReader {
  latest: bigint | undefined;

  constructor(client: PostgreSqlClient, authorization: RuntimeAuthorizationContext) {
    super(new PostgreSqlJournalRangeSource(client, authorization), JOURNAL_EVENT_REGISTRY);
  }

  override async readPartition(scope: PartitionScope, range?: SequenceRange) {
    const page = await super.readPartition(scope, range);
    for (const event of page)
      if (this.latest === undefined || event.simulationTime > this.latest)
        this.latest = event.simulationTime;
    return page;
  }
}

export interface EcologyCutRead {
  readonly measurements: PhysicalEcologyMeasurements;
  readonly cut: VerifiedEcologyCut;
}

/** Read a reproducible partition cut; later commits cannot change the sampled physical state. */
export async function readEcologyMeasurements(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  window: EcologyMeasurementWindow,
): Promise<PhysicalEcologyMeasurements> {
  return (await readEcologyCut(client, authorization, scope, window)).measurements;
}

function readerKey(authorization: RuntimeAuthorizationContext): string {
  const ceiling = authorization.privacyCeiling;
  return JSON.stringify([
    authorization.tenantId,
    authorization.principalId,
    ceiling.version,
    [...ceiling.allowedCategories].sort(),
  ]);
}

/**
 * `readEcologyMeasurements`, and the cut it verified. Without `after`, it validates every event of
 * the cut (snapshots can cover events the caller cannot read) and replays from the latest compatible
 * snapshot or the birth. With `after`, a cut an earlier read returned for the same scope, reader and
 * pack, it reads from `after`'s event on: that event must still be the one verified, and every later
 * event through the new cut is checked for scope, contiguity, payload hash and type as it replays
 * from `after`'s state. When the window starts at or after every event through `after`, the event
 * counts read only the events after it too.
 *
 * Events before `after` are not read again, so a change to them goes unseen. The runtime role holds
 * only SELECT and INSERT on `clockgrove.events`, so the runtime cannot make one; a role that can
 * update or delete journal rows (owner, migrator, admin) can, and only a read without `after`
 * would refuse it.
 */
export async function readEcologyCut(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope,
  window: EcologyMeasurementWindow,
  after?: VerifiedEcologyCut,
): Promise<EcologyCutRead> {
  if (window.throughSequence < 0n || window.fromSimulationTime < 0n)
    throw new RangeError("ecology window requires a nonnegative cut and start");
  if (after !== undefined && !verifiedCuts.has(after))
    throw new RangeError("ecology cut was not returned by readEcologyCut");
  const reader = readerKey(authorization);
  const events = new TimedRangeReader(client, authorization);
  const ports = {
    events,
    snapshots: new PostgreSqlSnapshotStore(client),
    artifacts: new PostgreSqlArtifactStore(client),
    birth: new PostgreSqlWorldProvisioningStore(client),
    decodeResource,
  };
  let state: WorldState;
  let anchor = after?.anchor;
  // Counting starts past `after` only when no event through it can fall in the window.
  let countFrom = 0n;
  if (after === undefined) {
    // Snapshots can cover events the caller cannot read; validate the entire cut separately.
    if (window.throughSequence > 0n)
      anchor = anchorOf(
        await events.readPartition(scope, { from: 1n, to: window.throughSequence }),
      );
    state = (
      await replayToSequence(authorization, scope, window.throughSequence, window.packHash, ports)
    ).state;
  } else {
    if (
      after.reader !== reader ||
      after.packHash !== window.packHash ||
      after.scope.tenantId !== scope.tenantId ||
      after.scope.worldId !== scope.worldId ||
      after.scope.timelineId !== scope.timelineId ||
      after.scope.partitionId !== scope.partitionId
    )
      throw new RangeError("ecology cut was verified for another scope, reader or pack");
    if (window.throughSequence < after.throughSequence)
      throw new RangeError("ecology window must not end before the verified cut");
    events.latest = after.latestEventTime;
    if (after.latestEventTime === undefined || window.fromSimulationTime >= after.latestEventTime)
      countFrom = after.throughSequence;
    if (after.anchor !== undefined) {
      const [event] = await events.readPartition(scope, {
        from: after.throughSequence,
        to: after.throughSequence,
      });
      if (event?.eventId !== after.anchor.eventId || event.payloadHash !== after.anchor.payloadHash)
        throw new JournalReadIntegrityError(
          "malformed-event",
          `sequence ${after.throughSequence} is not the event the cut verified`,
        );
    }
    state = (
      await replayPartition(
        scope,
        { state: after.state, coveredPartitionSequence: after.throughSequence },
        window.throughSequence,
        ports,
      )
    ).state;
    if (window.throughSequence > after.throughSequence)
      anchor = anchorOf(
        await events.readPartition(scope, {
          from: window.throughSequence,
          to: window.throughSequence,
        }),
      );
  }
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
          AND partition_sequence > $8 AND partition_sequence <= $5
          AND simulation_time > $6 AND simulation_time <= $7`,
      [
        scope.tenantId,
        scope.worldId,
        scope.timelineId,
        scope.partitionId,
        window.throughSequence.toString(),
        window.fromSimulationTime.toString(),
        state.simulationTime.toString(),
        countFrom.toString(),
      ],
    );
    const row = result.rows[0] as { events: string; bytes: string };
    return { events: safeCount(BigInt(row.events)), bytes: safeCount(BigInt(row.bytes)) };
  });
  const measurements = Object.freeze({
    population: actors.length,
    foodAvailability: safeCount(food),
    averageUnmetNeeds: needCount === 0n ? 0 : safeCount(unmet / needCount),
    shelterUse: actors.length === 0 ? 0 : safeCount((sheltered * 10000n) / BigInt(actors.length)),
    eventVolume: journal.events,
    storageGrowth: journal.bytes,
  });
  const cut: VerifiedEcologyCut = Object.freeze({
    scope,
    reader,
    packHash: window.packHash,
    throughSequence: window.throughSequence,
    ...(anchor === undefined ? {} : { anchor }),
    ...(events.latest === undefined ? {} : { latestEventTime: events.latest }),
    state,
  });
  verifiedCuts.add(cut);
  return Object.freeze({ measurements, cut });
}

function anchorOf(events: readonly StoredEvent[]): VerifiedEcologyCut["anchor"] {
  const event = events.at(-1);
  return event === undefined
    ? undefined
    : { eventId: event.eventId, payloadHash: event.payloadHash };
}
