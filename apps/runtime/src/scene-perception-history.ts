import {
  AuthorizationRefusedError,
  actorDecodeOptions,
  CLOCK_POLICY_CHANGED,
  computePayloadHash,
  decodeCanonicalNode,
  gameEndingOf,
  isSnapshotCompatible,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  JournalReadIntegrityError,
  loadPartitionSnapshot,
  plainValue,
  type RuntimeAuthorizationContext,
  replayBirth,
  replayBrought,
  replayCommons,
  replayMobility,
  replayRecordedReferee,
  replayRecordedUse,
  replayWithdrawn,
  SET_PLACE_SPEED,
  type StoredEvent,
  snapshotCompatibility,
  VISITOR_BROUGHT,
  VISITOR_COMMONS,
  VISITOR_MEDIA,
  VISITOR_MOBILITY,
  VISITOR_REFEREE,
  VISITOR_SOUND,
  VISITOR_USE,
  VISITOR_WITHDRAWN,
  type VisitorRefereePayload,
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
import { emptyVisitorSenses, type VisitorSenses } from "@clockgrove/kernel";
import {
  currentVisitorSenses,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import type { SceneFeedRequest } from "./scene-feed.js";

/** Fold once, keeping the opening senses and changes within the ordered scene window. */
export async function sceneSenses(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Parameters<typeof currentVisitorSenses>[2],
  after: bigint,
  head: bigint,
  onHearing?: Parameters<typeof currentVisitorSenses>[5],
) {
  let senses = emptyVisitorSenses;
  const changes: { sequence: bigint; senses: VisitorSenses }[] = [];
  try {
    await currentVisitorSenses(
      client,
      authorization,
      scope,
      head,
      (sequence, value) => {
        if (sequence <= after) senses = value;
        else changes.push({ sequence, senses: value });
      },
      onHearing,
    );
  } catch (error) {
    // Scene observers without visitor authority cannot read private history.
    if (!(error instanceof AuthorizationRefusedError)) throw error;
    return () => emptyVisitorSenses;
  }
  let next = 0;
  return (through: bigint) => {
    while (next < changes.length && changes[next]!.sequence <= through)
      senses = changes[next++]!.senses;
    return senses;
  };
}

const physical = new Set<string>(WORLD_KERNEL_EVENT_TYPES);

export interface SceneFeedStart {
  readonly cursor: string;
  readonly state: WorldState;
  readonly spaceId: SpaceId;
}

export async function* sceneHistory(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope & { readonly spaceId: SpaceId },
  pack: string | undefined,
  after: bigint,
  head: bigint,
  request: SceneFeedRequest & { readonly firstEventIsVisitor?: boolean },
  onComplete?: (state: WorldState) => void,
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
    // A shared guest's read (`after`) must cover its whole unread range: with no recent snapshot it
    // replays from an older fork or from birth rather than report a gap it would then skip.
    const unbounded = request.after !== undefined;
    const artifacts = request.artifacts;
    const latest =
      pack && artifacts
        ? (
            await snapshots.listRecent(
              authorization,
              scope,
              request.firstEventIsVisitor ? after + 1n : after,
              since > 0n && !unbounded ? since : 0n,
              FLASHBACK_BOUNDS.snapshotRefs,
            )
          ).find((ref) => isSnapshotCompatible(ref.compatibility, snapshotCompatibility(pack)))
        : undefined;
    if (latest && pack && artifacts) {
      state = (await loadPartitionSnapshot(authorization, latest, pack, { snapshots, artifacts }))
        .document.state;
      // VisitorTransition and VisitorSpeech leave physical state unchanged. Read the
      // covered visitor row for its citation even when its state came from the snapshot.
      through = latest.coveredPartitionSequence > after ? after : latest.coveredPartitionSequence;
    } else if (scope.timelineId.startsWith("branch:")) {
      const fork =
        artifacts &&
        (await new PostgreSqlBranchTimelines(client, {
          artifacts,
          decodeResource,
        }).readHistoryStart(authorization, scope));
      if (
        !fork ||
        (fork.coveredPartitionSequence < since && !unbounded) ||
        fork.coveredPartitionSequence > after
      ) {
        yield null;
        return;
      }
      state = fork.state;
      through = fork.coveredPartitionSequence;
    } else {
      if (since > 0n && !unbounded) {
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
  if (through >= head) return onComplete?.(state);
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
    if (event.type === VISITOR_REFEREE) {
      const { effect } = event.payload as VisitorRefereePayload;
      state = replayRecordedReferee(state, effect);
      if (through > after && effect.transition) yield { state, event, kernelEvent: undefined };
    } else if (event.type === VISITOR_USE) {
      state = replayRecordedUse(state, event.payload);
      if (through > after) yield { state, event, kernelEvent: undefined };
    } else if (event.type === VISITOR_MOBILITY) {
      state = replayMobility(state, event.payload);
    } else if (event.type === VISITOR_COMMONS) {
      state = replayCommons(state, event.payload);
      if (through > after && gameEndingOf(event.payload))
        yield { state, event, kernelEvent: undefined };
    } else if (event.type === VISITOR_BROUGHT) {
      state = replayBrought(state, event.payload);
    } else if (event.type === VISITOR_WITHDRAWN) {
      state = replayWithdrawn(state, event.payload);
    } else if (event.type === CLOCK_POLICY_CHANGED) {
      if (through > after && (event.payload as { reason?: unknown }).reason === SET_PLACE_SPEED)
        yield { state, event, kernelEvent: undefined };
    } else if (physical.has(event.type)) {
      const kernelEvent = plainValue(
        decodeCanonicalNode((event.payload as { kernelEvent: never }).kernelEvent),
      ) as WorldEvent;
      state = reduceWorldEvent(state, kernelEvent);
      if (through > after) yield { state, event, kernelEvent };
    } else if (
      // Presence, speech, sounds and found media leave the physical state unchanged.
      through > after &&
      (event.type === "VisitorTransition" ||
        event.type === "VisitorSpeech" ||
        event.type === VISITOR_SOUND ||
        event.type === VISITOR_MEDIA)
    ) {
      yield { state, event, kernelEvent: undefined };
    }
  }
  onComplete?.(state);
}
