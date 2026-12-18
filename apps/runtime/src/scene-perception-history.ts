import {
  actorDecodeOptions,
  computePayloadHash,
  decodeCanonicalNode,
  isSnapshotCompatible,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  JournalReadIntegrityError,
  loadPartitionSnapshot,
  plainValue,
  type RuntimeAuthorizationContext,
  replayBirth,
  replayMobility,
  replayRecordedUse,
  type StoredEvent,
  snapshotCompatibility,
  VISITOR_HEARING,
  VISITOR_MOBILITY,
  VISITOR_SENSE,
  VISITOR_USE,
  WORLD_KERNEL_EVENT_TYPES,
  type WorldPartitionScope,
} from "@clockgrove/application";
import {
  decodeEventBytes,
  FLASHBACK_BOUNDS,
  resolveEventType,
  type SpaceId,
} from "@clockgrove/contracts";
import { reduceWorldEvent, type WorldEvent, type WorldState } from "@clockgrove/domain";
import {
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import type { SceneFeedRequest } from "./scene-feed.js";

const physical = new Set<string>(WORLD_KERNEL_EVENT_TYPES);

export interface SceneFeedStart {
  readonly cursor: string;
  readonly state: WorldState;
  readonly spaceId: SpaceId;
}

export async function* sceneHistory(...args: Parameters<typeof replayScene>) {
  yield* replayScene(...args);
}

export async function sceneStateAt(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope & { readonly spaceId: SpaceId },
  pack: string | undefined,
  through: bigint,
  request: SceneFeedRequest,
) {
  // Replay to the comparison cut without requesting any subsequent perceptions.
  const result = await replayScene(
    client,
    authorization,
    scope,
    pack,
    through,
    through,
    request,
  ).next();
  return result.done ? result.value : undefined;
}

async function* replayScene(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope & { readonly spaceId: SpaceId },
  pack: string | undefined,
  after: bigint,
  head: bigint,
  request: SceneFeedRequest,
) {
  const source = new PostgreSqlJournalRangeSource(client, authorization);
  const cached = request.start;
  let state: WorldState;
  let through: bigint;
  if (cached && cached.cursor === request.cursor) {
    through = after;
    state = cached.state;
  } else {
    const snapshots = new PostgreSqlSnapshotStore(client);
    const since = after - BigInt(FLASHBACK_BOUNDS.catchUpEvents);
    const artifacts = request.artifacts;
    const latest =
      pack && artifacts
        ? (
            await snapshots.listRecent(
              authorization,
              scope,
              after,
              since > 0n ? since : 0n,
              FLASHBACK_BOUNDS.snapshotRefs,
            )
          ).find((ref) => isSnapshotCompatible(ref.compatibility, snapshotCompatibility(pack)))
        : undefined;
    if (latest && pack && artifacts) {
      state = (await loadPartitionSnapshot(authorization, latest, pack, { snapshots, artifacts }))
        .document.state;
      through = latest.coveredPartitionSequence;
    } else if (scope.timelineId.startsWith("branch:")) {
      const fork =
        artifacts &&
        (await new PostgreSqlBranchTimelines(client, {
          artifacts,
          decodeResource,
        }).readHistoryStart(authorization, scope));
      if (!fork || fork.coveredPartitionSequence < since || fork.coveredPartitionSequence > after) {
        yield null;
        return;
      }
      state = fork.state;
      through = fork.coveredPartitionSequence;
    } else {
      if (since > 0n) {
        yield null;
        return;
      }
      const birth = new PostgreSqlWorldProvisioningStore(client);
      state = (
        await replayBirth(authorization, scope, {
          birth,
          decodeResource,
          events: new JournalRangeReader(source, JOURNAL_EVENT_REGISTRY),
        })
      ).state;
      through = 0n;
    }
  }
  // Row-level security hides private entries. Their positions are holes in a public read,
  // so verify each visible envelope without requiring consecutive sequence numbers.
  if (through >= head) return state;
  const rows = await source.readPartitionRows(scope, { from: through + 1n, to: head });
  for (const bytes of rows.eventBytes) {
    const event: StoredEvent = decodeEventBytes(bytes, actorDecodeOptions(bytes));
    resolveEventType(JOURNAL_EVENT_REGISTRY, event.type, event.schemaVersion);
    if (
      event.tenantId !== scope.tenantId ||
      event.worldId !== scope.worldId ||
      event.timelineId !== scope.timelineId ||
      event.partitionId !== scope.partitionId ||
      event.privacyClass !== "public_scene" ||
      event.partitionSequence <= through ||
      event.partitionSequence > head
    )
      throw new JournalReadIntegrityError("malformed-event", event.eventId);
    if (computePayloadHash(event.payload) !== event.payloadHash)
      throw new JournalReadIntegrityError("payload-hash-mismatch", event.eventId);
    through = event.partitionSequence;
    if (event.type === VISITOR_USE) {
      state = replayRecordedUse(state, event.payload);
      if (through > after) yield { state, event, kernelEvent: undefined };
    } else if (event.type === VISITOR_MOBILITY) {
      state = replayMobility(state, event.payload);
    } else if (physical.has(event.type)) {
      const kernelEvent = plainValue(
        decodeCanonicalNode((event.payload as { kernelEvent: never }).kernelEvent),
      ) as WorldEvent;
      state = reduceWorldEvent(state, kernelEvent);
      if (through > after) yield { state, event, kernelEvent };
    } else if (
      through > after &&
      (event.type === "VisitorTransition" ||
        event.type === "VisitorSpeech" ||
        event.type === VISITOR_HEARING ||
        event.type === VISITOR_SENSE)
    ) {
      yield { state, event, kernelEvent: undefined };
    }
  }
  return state;
}
