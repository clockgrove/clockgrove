import {
  actorDecodeOptions,
  CLOCK_POLICY_CHANGED,
  changesWorld,
  computePayloadHash,
  decodeCanonicalNode,
  gameEndingOf,
  isSnapshotCompatible,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  JournalReadIntegrityError,
  loadPartitionSnapshot,
  nextInPlay,
  plainValue,
  type RuntimeAuthorizationContext,
  replayBirth,
  replayVisitorEvent,
  roundNewsOf,
  SET_PLACE_SPEED,
  type StoredEvent,
  snapshotCompatibility,
  VISITOR_BROUGHT,
  VISITOR_COMMONS,
  VISITOR_EXAMINED,
  VISITOR_FASTENING,
  VISITOR_HOLDING,
  VISITOR_MEDIA,
  VISITOR_MOBILITY,
  VISITOR_REFEREE,
  VISITOR_REPLIED,
  VISITOR_SENSE,
  VISITOR_SOUND,
  VISITOR_SPEECH,
  VISITOR_TRANSITION,
  VISITOR_USE,
  VISITOR_WAIT,
  VISITOR_WITHDRAWN,
  VISITOR_WRITTEN,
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
import {
  clashOf,
  findEntity,
  gameFactOf,
  parseVisitorAmountFact,
  parseWayFact,
  reduceWorldEvent,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { recallFactOf } from "@clockgrove/kernel";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  type PostgreSqlClient,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  type PostgreSqlWorldOwnerReader,
  PostgreSqlWorldProvisioningStore,
  visitorEvidenceEvents,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import type { SceneFeedRequest } from "./scene-feed.js";
import { claimedThing, contactOf, friendFact } from "./scene-friends.js";

export type LookReplay = NonNullable<
  NonNullable<Awaited<ReturnType<PostgreSqlWorldOwnerReader["lookSnapshot"]>>>["requests"]["replay"]
> & {
  readonly snapshot?: Pick<SceneFeedStart, "sequence" | "state">;
  readonly birth?: import("@clockgrove/application").StoredBirth;
  readonly page?: (from: bigint) => Promise<Uint8Array[]>;
};

const physical = new Set<string>(WORLD_KERNEL_EVENT_TYPES);

export interface SceneFeedStart {
  readonly crossing?: {
    readonly movementId: string;
    readonly description: string;
    readonly detailLevel: string;
    readonly modality: string;
  };
  readonly cursor: string;
  readonly sequence: bigint;
  readonly state: WorldState;
}

/** Decision: rows held at once while a long stretch is replayed: as many as any catch-up may. */
const ROWS = BigInt(FLASHBACK_BOUNDS.catchUpEvents);

/** How many more events a read may replay; what one replays is taken off it. */
export interface ReplayBudget {
  left: bigint;
}

export async function* sceneHistory(
  client: PostgreSqlClient,
  authorization: RuntimeAuthorizationContext,
  scope: WorldPartitionScope & { readonly spaceId: SpaceId },
  pack: string | undefined,
  /** The origin is birth or the preview fork, independent of when the reader joined. */
  startAfter: bigint | "origin",
  head: bigint,
  request: SceneFeedRequest & {
    readonly claimed?: import("./guest-perceptions.js").ClaimedLook;
    readonly stay?: import("./stay-history.js").StayHistory;
    readonly lookReplay?: LookReplay;
    readonly firstEventIsVisitor?: boolean;
    /** Include indirect changes of room, such as a group carrying a lift. */
    readonly bodyChanges?: boolean;
    /** With it, a range whose nearest start is further back than what is left is a gap. */
    readonly replay?: ReplayBudget;
  },
  onComplete?: (state: WorldState) => void,
  replayed?: (event: StoredEvent, before: WorldState, state: WorldState) => void,
) {
  const after = startAfter === "origin" ? 0n : startAfter;
  const source = new PostgreSqlJournalRangeSource(client, authorization);
  const cached = request.start;
  let lookReplay: LookReplay | undefined;
  let state: WorldState;
  let through: bigint;
  /** The last event `state` holds already, which may be the first one read. */
  let covered = 0n;
  if (request.stay) {
    state = request.stay.state;
    through = request.stay.sequence;
  } else if (request.claimed?.news.replay) {
    lookReplay = request.claimed.news.replay;
    through = lookReplay.from;
    const start = request.claimed.starts.get(through);
    const origin = request.claimed.news.origin;
    if (start) state = start.state;
    else if (origin && through === 0n) {
      state = (
        await replayBirth(authorization, scope, {
          birth: { readBirth: async () => origin },
          decodeResource,
          events: new JournalRangeReader(source, JOURNAL_EVENT_REGISTRY),
        })
      ).state;
    } else throw new Error("Missing claimed start");
  } else if (request.lookReplay?.snapshot) {
    lookReplay = request.lookReplay;
    state = request.lookReplay.snapshot.state;
    through = request.lookReplay.snapshot.sequence;
  } else if (request.lookReplay?.birth) {
    const birth = request.lookReplay.birth;
    state = (
      await replayBirth(authorization, scope, {
        birth: { readBirth: async () => birth },
        decodeResource,
        events: new JournalRangeReader(source, JOURNAL_EVENT_REGISTRY),
      })
    ).state;
    through = 0n;
    lookReplay = request.lookReplay;
  } else if (cached && cached.sequence === after && cached.cursor === request.cursor) {
    lookReplay = request.lookReplay;
    through = after;
    state = cached.state;
  } else {
    const snapshots = new PostgreSqlSnapshotStore(client);
    const since = after - BigInt(FLASHBACK_BOUNDS.catchUpEvents);
    // A shared guest's read (`after`) must cover its whole unread range: with no recent snapshot it
    // replays from an older fork or from birth rather than report a gap it would then skip.
    const unbounded = request.after !== undefined;
    const artifacts =
      request.artifacts ?? (request.claimed ? new PostgreSqlArtifactStore(client) : undefined);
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
        (startAfter !== "origin" && fork.coveredPartitionSequence > after)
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
  if (request.replay) {
    if (head - through > request.replay.left) {
      yield null;
      return;
    }
    if (head > through) request.replay.left -= head - through;
  }
  // Row-level security hides private entries. Their positions are holes in a public read,
  // so verify each visible envelope without requiring consecutive sequence numbers.
  if (through >= head) return onComplete?.(state);
  const decode = (bytes: Uint8Array): StoredEvent =>
    decodeEventBytes(bytes, actorDecodeOptions(bytes));
  const supplied = lookReplay?.events(through + 1n);
  let next = supplied?.next();
  function readThrough(to: bigint) {
    const eventBytes: Uint8Array[] = [];
    while (next && !next.done && next.value.sequence <= to) {
      eventBytes.push(next.value.bytes);
      next = supplied?.next();
    }
    return { eventBytes, takenBack: undefined };
  }
  for (let from = through + 1n; from <= head; from += ROWS) {
    const range = { from, to: from + ROWS > head ? head : from + ROWS - 1n };
    const rows = request.stay
      ? { eventBytes: await request.stay.read(from, range.to), takenBack: undefined }
      : lookReplay?.page
        ? { eventBytes: await lookReplay.page(from), takenBack: undefined }
        : supplied
          ? readThrough(range.to)
          : await source.readPartitionRows(scope, range);
    // An undo took back what the reader was shown last: what follows is no change of what they hold, so
    // they start again from the world as it is.
    if (
      from === through + 1n &&
      request.cursor !== undefined &&
      request.presence === undefined &&
      request.after === undefined &&
      nextInPlay(after, rows.takenBack) !== after
    ) {
      yield null;
      return;
    }
    // What visitors found, lit and hold unseen is private evidence, but the state every reader is shown
    // a part of holds it: it is folded here. Only changes of light and pieces are yielded, to a reader who
    // tells each visitor no more than their part of it.
    const evidence =
      supplied || request.stay
        ? []
        : (await visitorEvidenceEvents(client, authorization, scope, range)).map(decode);
    const events = [...rows.eventBytes.map(decode), ...evidence].sort((a, b) =>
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
          (event.type === VISITOR_SENSE || event.type === VISITOR_HOLDING
            ? "operator_evidence"
            : "public_scene") ||
        event.partitionSequence <= through ||
        event.partitionSequence > head
      )
        throw new JournalReadIntegrityError("malformed-event", event.eventId);
      if (computePayloadHash(event.payload) !== event.payloadHash)
        throw new JournalReadIntegrityError("payload-hash-mismatch", event.eventId);
      through = event.partitionSequence;
      const before = state;
      let kernelEvent: WorldEvent | undefined;
      if (physical.has(event.type)) {
        kernelEvent = plainValue(
          decodeCanonicalNode((event.payload as { kernelEvent: never }).kernelEvent),
        ) as WorldEvent;
        state = reduceWorldEvent(state, kernelEvent);
      } else if (changesWorld(event.type) && through > covered)
        state = replayVisitorEvent(state, event);
      if (through <= after) continue;
      replayed?.(event, before, state);
      const fuelSources = spentFuel(event, kernelEvent).filter(
        (id) => findEntity(before.entities, id)?.burning,
      );
      if (
        fuelSources.length ||
        kernelEvent !== undefined ||
        isShown(event) ||
        before.holdsFor !== state.holdsFor ||
        before.deliveries !== state.deliveries ||
        (request.bodyChanges && before.visitors !== state.visitors)
      )
        yield { before, state, event, kernelEvent, fuelSources };
    }
  }
  onComplete?.(state);
}

/** The sources of a burn, pour or recipe, including those nested in a visitor act. */
function spentFuel(event: StoredEvent, physical?: WorldEvent): readonly string[] {
  if (physical?.type === "amount.settled" && physical.payload.change === "use")
    return [physical.payload.objectId];
  if (physical?.type === "amount.joined" || physical?.type === "resource.transferred")
    return [physical.payload.fromObjectId];
  if (physical?.type === "amount.made") return physical.payload.used.map((each) => each.objectId);
  if (event.type !== VISITOR_COMMONS) return [];
  const { fact } = event.payload as { fact?: { action?: string } };
  if (fact?.action !== "amounts") return [];
  return (
    parseVisitorAmountFact(fact)?.changes.flatMap(({ type, payload }) =>
      type === "amount.joined" || type === "resource.transferred"
        ? [payload.fromObjectId]
        : type === "amount.made"
          ? payload.used.map((each) => each.objectId)
          : [],
    ) ?? []
  );
}

export function turnOpening(payload: unknown) {
  if (!payload || typeof payload !== "object" || !("fact" in payload)) return;
  const raw = payload.fact;
  if (!raw || typeof raw !== "object" || !("beginsTurn" in raw)) return;
  const fact = gameFactOf(raw);
  return fact?.action === "game-turn" && fact.beginsTurn ? fact : undefined;
}

/**
 * Whether a visitor's act, or a change of the place's own speed, may itself be perceived; the rest
 * only change the state.
 */
const isShown = ({ type, payload }: StoredEvent) =>
  type === VISITOR_FASTENING ||
  type === VISITOR_BROUGHT ||
  type === VISITOR_WITHDRAWN ||
  type === VISITOR_WRITTEN ||
  type === VISITOR_REPLIED ||
  type === VISITOR_MOBILITY ||
  (type === VISITOR_SENSE && (payload as { kind: string }).kind === "light-changed") ||
  type === VISITOR_TRANSITION ||
  type === VISITOR_SPEECH ||
  type === VISITOR_SOUND ||
  type === VISITOR_EXAMINED ||
  type === VISITOR_MEDIA ||
  type === VISITOR_USE ||
  type === VISITOR_HOLDING ||
  (type === CLOCK_POLICY_CHANGED &&
    [SET_PLACE_SPEED, VISITOR_WAIT].includes((payload as { reason: string }).reason)) ||
  (type === VISITOR_COMMONS &&
    ((payload as { fact?: { kind?: string } }).fact?.kind === "gift" ||
      parseWayFact((payload as { fact?: unknown }).fact) !== undefined ||
      recallFactOf((payload as { fact?: unknown }).fact) !== undefined ||
      gameEndingOf(payload) !== undefined ||
      roundNewsOf(payload) !== undefined ||
      turnOpening(payload) !== undefined ||
      contactOf(payload) !== undefined ||
      claimedThing(payload) !== undefined ||
      friendFact(payload) !== undefined ||
      clashOf(payload) !== undefined)) ||
  (type === VISITOR_REFEREE && (payload as VisitorRefereePayload).effect.transition !== undefined);
