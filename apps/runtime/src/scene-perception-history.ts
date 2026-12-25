import {
  actorDecodeOptions,
  changesWorld,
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
  replayVisitorEvent,
  type StoredEvent,
  snapshotCompatibility,
  VISITOR_COMMONS,
  VISITOR_MEDIA,
  VISITOR_REFEREE,
  VISITOR_SENSE,
  VISITOR_SOUND,
  VISITOR_SPEECH,
  VISITOR_TRANSITION,
  VISITOR_USE,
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
import {
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
  visitorSenseEvents,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import type { SceneFeedRequest } from "./scene-feed.js";

<<<<<<< 9f7ddb20b670468a12bd1ecf0edac317ffdfe198
/** Fold once, keeping the opening senses and changes within the ordered scene window. */
export async function sceneSenses(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: Parameters<typeof currentVisitorSenses>[2],
  after: bigint,
  head: bigint,
  onHearing?: Parameters<typeof currentVisitorSenses>[5],
  read = currentVisitorSenses,
) {
  let senses = emptyVisitorSenses;
  const changes: { sequence: bigint; senses: VisitorSenses }[] = [];
  try {
    await read(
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

=======
>>>>>>> 26abc8a26cfe43d62945e4eb49eaa648171c98fe
const physical = new Set<string>(WORLD_KERNEL_EVENT_TYPES);

export interface SceneFeedStart {
  readonly cursor: string;
  readonly state: WorldState;
}

export async function* sceneHistory(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope & { readonly spaceId: SpaceId },
  pack: string | undefined,
  after: bigint,
  head: bigint,
  request: SceneFeedRequest & {
    readonly firstEventIsVisitor?: boolean;
  },
  onComplete?: (state: WorldState) => void,
) {
  const source = new PostgreSqlJournalRangeSource(client, authorization);
  const cached = request.start;
  let state: WorldState;
  let through: bigint;
  /** The last event `state` holds already, which may be the first one read. */
  let covered = 0n;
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
      covered = latest.coveredPartitionSequence;
      // Read the covered visitor row for its citation even when its state came from the snapshot.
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
  const range = { from: through + 1n, to: head };
  const decode = (bytes: Uint8Array): StoredEvent =>
    decodeEventBytes(bytes, actorDecodeOptions(bytes));
  const rows = await source.readPartitionRows(scope, range);
  // What visitors found and lit is private evidence, but the state every reader is shown a part of
  // holds it: it is folded here and never yielded.
  const sensed = (await visitorSenseEvents(client, authorization, scope, range)).map(decode);
  const events = [...rows.eventBytes.map(decode), ...sensed].sort((a, b) =>
    a.partitionSequence < b.partitionSequence ? -1 : 1,
  );
  for (const event of events) {
    resolveEventType(JOURNAL_EVENT_REGISTRY, event.type, event.schemaVersion);
    if (
      event.tenantId !== scope.tenantId ||
      event.worldId !== scope.worldId ||
      event.timelineId !== scope.timelineId ||
      event.partitionId !== scope.partitionId ||
      event.privacyClass !==
        (event.type === VISITOR_SENSE ? "operator_evidence" : "public_scene") ||
      event.partitionSequence <= through ||
      event.partitionSequence > head
    )
      throw new JournalReadIntegrityError("malformed-event", event.eventId);
    if (computePayloadHash(event.payload) !== event.payloadHash)
      throw new JournalReadIntegrityError("payload-hash-mismatch", event.eventId);
    through = event.partitionSequence;
    let kernelEvent: WorldEvent | undefined;
    if (physical.has(event.type)) {
      kernelEvent = plainValue(
        decodeCanonicalNode((event.payload as { kernelEvent: never }).kernelEvent),
      ) as WorldEvent;
      state = reduceWorldEvent(state, kernelEvent);
    } else if (changesWorld(event.type) && through > covered)
      state = replayVisitorEvent(state, event);
    if (through > after && (kernelEvent !== undefined || isShown(event)))
      yield { state, event, kernelEvent };
  }
  onComplete?.(state);
}

/** Whether a visitor's public act may itself be perceived; the rest only change the state. */
const isShown = ({ type, payload }: StoredEvent) =>
  type === VISITOR_TRANSITION ||
  type === VISITOR_SPEECH ||
  type === VISITOR_SOUND ||
  type === VISITOR_MEDIA ||
  type === VISITOR_USE ||
  (type === VISITOR_COMMONS && gameEndingOf(payload) !== undefined) ||
  (type === VISITOR_REFEREE && (payload as VisitorRefereePayload).effect.transition !== undefined);
