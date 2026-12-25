import {
  type BeliefRevisedPayload,
  type BelievedDeed,
  type BelievedDoer,
  type BelievedPart,
  type ClaimedDoer,
  type CognitiveEventDraft,
  DEED_POLICY_TYPE,
  type DeedClaim,
  type DeedKind,
  type DeedPolicy,
  type DeedSource,
  decodeDeedPolicy,
  type PerceptionRecordedPayload,
} from "@clockgrove/contracts";
import type { WorldEntity, WorldEvent, WorldState } from "@clockgrove/domain";
import { canonicalBytes } from "../canonical.js";
import { sha256Hex } from "../perception/sha256.js";
import type { TellPayload } from "../world/input.js";
import {
  type BeliefHistoryRevision,
  type BeliefPolicy,
  type BeliefScope,
  beliefIdOf,
  beliefRevisionDraft,
  checkBeliefHistory,
  learningOn,
  type RevisingEpisode,
} from "./beliefs.js";

/** The world's one installed deed policy, or undefined when its packs have none. */
export function installedDeedPolicy(
  installed: readonly { readonly id: string; readonly value: unknown }[],
): DeedPolicy | undefined {
  const found = installed.filter(
    ({ value }) => (value as { type?: unknown } | null)?.type === DEED_POLICY_TYPE,
  );
  if (found.length > 1) throw new Error("more than one deed policy is installed");
  const [only] = found;
  return only === undefined ? undefined : decodeDeedPolicy(only.value, only.id);
}

/**
 * The ID of the deed one committed event did: `deed:` and the SHA-256 of the canonical
 * `["deed", worldId, sourceEventId]`, so all who believe something of it mean the same deed. A
 * story of a deed that never was names any source of its own.
 */
export function deedIdOf(worldId: string, sourceEventId: string): string {
  return `deed:${sha256Hex(canonicalBytes(["deed", worldId, sourceEventId]))}`;
}

/** A deed as it was truly done. No character reads one: each observes it (`observeDeed`). */
export interface DoneDeed {
  readonly kind: DeedKind;
  readonly doerId: string;
  /** Whose thing or person it was; for a gift, who it was given to. */
  readonly ownerId: string;
  /** Absent for a deed done to a person. */
  readonly thingId?: string;
  readonly part?: true;
}

/** Whether an entity is someone: it has needs of its own, or can be talked with. */
export const isCharacter = (entity: WorldEntity | undefined): boolean =>
  entity?.needs !== undefined || entity?.conversationMode !== undefined;

const entityOf = (state: WorldState, id: string | undefined): WorldEntity | undefined =>
  id === undefined ? undefined : state.entities.find(({ objectId }) => objectId === id);

/** The character that has `id` on it, through whatever holds it; a character has itself. */
function keeperOf(state: WorldState, id: string | undefined): string | undefined {
  const passed = new Set<string>();
  let entity = entityOf(state, id);
  while (entity !== undefined && !isCharacter(entity) && !passed.has(entity.objectId)) {
    passed.add(entity.objectId);
    entity = entityOf(state, entity.containment?.containerId);
  }
  return isCharacter(entity) ? entity?.objectId : undefined;
}

/** Whose a thing is: as the pack says, else the character that has it on it. */
export function ownerOfThing(
  state: WorldState,
  policy: DeedPolicy,
  thingId: string,
): string | undefined {
  return Object.hasOwn(policy.owners, thingId) ? policy.owners[thingId] : keeperOf(state, thingId);
}

/**
 * The IDs of the transfers among `events` that settled a trade, which both sides agreed to: the two
 * its `trade.settled` follows in the same command (`packages/domain/src/trades.ts`).
 */
export function agreedTransfers(
  events: readonly {
    readonly eventId: string;
    readonly commandId: string;
    readonly kernelEvent: WorldEvent;
  }[],
): ReadonlySet<string> {
  const agreed = new Set<string>();
  for (const [index, settled] of events.entries()) {
    if (settled.kernelEvent.type !== "trade.settled") continue;
    for (const { eventId, commandId, kernelEvent } of events.slice(Math.max(0, index - 2), index))
      if (commandId === settled.commandId && kernelEvent.type === "resource.transferred")
        agreed.add(eventId);
  }
  return agreed;
}

/**
 * The deed a committed event did, or undefined: a character ate of, took from, took away or did
 * away with what is another's, gave another something, or put another's thing back where that
 * other keeps things. `before` is the state the event met. The caller passes over a trade's
 * transfers (`agreedTransfers`).
 */
export function deedOfEvent(
  before: WorldState,
  event: WorldEvent,
  policy: DeedPolicy,
): DoneDeed | undefined {
  let doerId: string | undefined = event.attribution.effectiveActorId;
  let thingId: string;
  let into: string | undefined;
  let kind: DeedKind = "took";
  let part = false;
  switch (event.type) {
    case "resource.consumed":
      doerId = event.payload.consumerId;
      thingId = event.payload.objectId;
      part = leavesSome(before, thingId, event.payload.quantity);
      break;
    case "resource.transferred":
      thingId = event.payload.fromObjectId;
      into = event.payload.toObjectId;
      part = leavesSome(before, thingId, event.payload.quantity);
      break;
    case "containment.put":
      thingId = event.payload.objectId;
      into = event.payload.containerId;
      break;
    case "containment.transferred":
      thingId = event.payload.objectId;
      into = event.payload.toContainerId;
      break;
    case "containment.removed":
      thingId = event.payload.objectId;
      break;
    case "object.retired":
      thingId = event.payload.objectId;
      kind = "broke";
      break;
    default:
      return undefined;
  }
  if (doerId === undefined || !isCharacter(entityOf(before, doerId))) return undefined;
  if (thingId === doerId) return undefined;
  const ownerId = ownerOfThing(before, policy, thingId);
  // What goes into anything the doer carries is with the doer, whosever the bag is.
  const kept = into !== undefined && keeperOf(before, into) === doerId;
  const taker = into === undefined ? undefined : kept ? doerId : ownerOfThing(before, policy, into);
  const share = part ? { part: true as const } : {};
  if (taker !== undefined && taker !== doerId) {
    if (taker === keeperOf(before, thingId)) return undefined;
    // One who hands on a third's thing still took it, and that is the graver deed.
    if (ownerId === undefined || ownerId === doerId || ownerId === taker)
      return {
        kind: ownerId === taker ? "returned" : "gave",
        doerId,
        ownerId: taker,
        thingId,
        ...share,
      };
  }
  if (ownerId === undefined || ownerId === doerId) return undefined;
  // Setting another's thing down somewhere is neither a taking nor a kindness.
  if (event.type === "containment.put" && taker !== doerId) return undefined;
  // Nor is moving or setting down what the doer already has on it: it took that before.
  if (MOVES.has(event.type) && keeperOf(before, thingId) === doerId) return undefined;
  return { kind, doerId, ownerId, thingId, ...share };
}

const MOVES: ReadonlySet<string> = new Set([
  "containment.put",
  "containment.removed",
  "containment.transferred",
  "resource.transferred",
]);

function leavesSome(before: WorldState, thingId: string, quantity: number): boolean {
  return (entityOf(before, thingId)?.resource?.quantity ?? 0) > quantity;
}

/** What one character's senses told it of a deed, or another character did. */
export interface ObservedDeed {
  readonly deedId: string;
  readonly kind: DeedKind;
  /** How sure it leaves its holder that the deed happened, in basis points. */
  readonly confidence: number;
  readonly deed: BelievedDeed;
}

/** What is heard as itself from another room, and what only in the room it is done in. */
const HEARD_FAR: ReadonlySet<DeedKind> = new Set(["forced", "broke"]);
const HEARD_NEAR: ReadonlySet<DeedKind> = new Set(["forced", "broke", "shoved"]);

/** The senses that tell a deed was done, or that something was, but never who or what. */
const BLIND: ReadonlySet<string> = new Set(["sound", "smell", "touch"]);

/**
 * What an observer perceives of an event that did a deed: `perceived` less whoever and whatever its
 * sense cannot name. It still knows itself, and the doer knows its own deed.
 */
export function perceivedOfDeed<T>(
  perceived: T & { readonly actorId: string | null; readonly targetId: string | null },
  { doerId }: DoneDeed,
  modality: string,
  observerId: string,
) {
  if (!BLIND.has(modality) || observerId === doerId) return perceived;
  const own = (id: string | null) => (id === observerId ? id : null);
  return { ...perceived, actorId: own(perceived.actorId), targetId: own(perceived.targetId) };
}

/**
 * What `perception` of a deed done in `placeId` lets its owner believe, or undefined when its
 * senses cannot tell that a deed was done. In full sight it knows what was done, to what, whose it
 * was and who did it; in poor sight, only that it was done there. A sound tells the kind of a noisy
 * deed and, in the same room, the place; from another room, only where the hearer stood and which
 * way it came from. It never tells who. One who is shoved knows it was itself. No other sense tells
 * a deed from an act on one's own things.
 */
export function observeDeed(
  done: DoneDeed,
  worldId: string,
  placeId: string,
  perception: PerceptionRecordedPayload,
  { confidence: sure }: DeedPolicy,
): ObservedDeed | undefined {
  const observerId = perception.provenance.ownerActorId;
  const { perceived, modality, detailLevel } = perception;
  const { kind, doerId, ownerId, thingId, part } = done;
  if (perceived === undefined || detailLevel === "none" || observerId === doerId) return undefined;
  const at = perceived.simulationTime;
  const known = (source: DeedSource, confidence: number, rest: Partial<BelievedDeed>) => ({
    deedId: deedIdOf(worldId, perception.sourceEventId),
    kind,
    confidence,
    deed: { at, atRevision: perception.sourceRevision, ...rest, source, since: at },
  });
  if (modality === "sight") {
    if (detailLevel === "reduced") return known("seen", sure.seen, { placeId });
    return known("seen", sure.seen, {
      placeId,
      ...(thingId === undefined ? {} : { thingId }),
      ...(part === undefined ? {} : { part }),
      ownerId,
      doer: { personId: doerId, confidence: sure.seen, source: "seen", since: at },
    });
  }
  if (modality !== "sound") return undefined;
  if (perceived.spaceId !== placeId)
    return HEARD_FAR.has(kind)
      ? known("heard", sure.heard, {
          // The kernel carries a sound through one exit, so the way it came is the room next door.
          heard: { at: perceived.spaceId, distance: 1, way: placeId },
        })
      : undefined;
  return HEARD_NEAR.has(kind)
    ? known("heard", sure.heard, {
        placeId,
        ...(kind === "shoved" && ownerId === observerId ? { ownerId } : {}),
      })
    : undefined;
}

/** What a character that holds `belief` tells another of the deed: only what it believes itself. */
export function tellOfDeed(belief: BeliefRevisedPayload, recipientId: string): TellPayload {
  const { proposition, deed } = belief;
  if (deed === undefined) throw new RangeError("only a belief about a deed tells of one");
  const {
    doer,
    details: _details,
    source: _source,
    tellerId: _teller,
    since: _since,
    ...what
  } = deed;
  return {
    schemaVersion: 1,
    recipientId,
    subjectId: proposition.subject,
    relation: proposition.relation,
    deed: { ...what, ...(doer === undefined ? {} : { doer: claimed(doer) }) },
  };
}

function claimed({ personId, height }: ClaimedDoer): ClaimedDoer {
  return {
    ...(personId === undefined ? {} : { personId }),
    ...(height === undefined ? {} : { height }),
  };
}

/** Something told of a deed: who said it, to a listener that trusts them this much. */
export interface ToldDeed {
  readonly speakerId: string;
  readonly deedId: string;
  readonly kind: DeedKind;
  readonly claim: DeedClaim;
}

/**
 * What a listener believes of what it is told: the kind of deed, and who did it, each no surer than
 * testimony is worth nor than the speaker itself is, by the listener's trust in the speaker. A
 * speaker that names someone it does not itself believe did it is as convincing as an honest one.
 */
export function hearDeed(
  { speakerId, deedId, kind, claim }: ToldDeed,
  at: number,
  trust: number,
  testimonyConfidence: number,
  speakerBelief: BeliefRevisedPayload | undefined,
): ObservedDeed {
  const worth = (own: number | undefined): number =>
    Math.floor((Math.min(testimonyConfidence, own ?? testimonyConfidence) * trust) / 10000);
  const { doer, ...what } = claim;
  const believed = speakerBelief?.deed;
  const own = believed?.doer;
  const same = doer !== undefined && own?.personId === doer.personId && own?.height === doer.height;
  const doerConfidence = worth(same ? own?.confidence : undefined);
  const told = { source: "told", tellerId: speakerId, since: at } as const;
  const confidence = worth(speakerBelief?.confidence);
  // What it repeats of the thing as it holds it is worth no more than how it came to know that.
  const stated = [
    [what.placeId, believed?.placeId],
    [what.thingId, believed?.thingId],
    [what.ownerId, believed?.ownerId],
  ].filter(([said]) => said !== undefined);
  const repeats = stated.length > 0 && stated.every(([said, held]) => said === held);
  const detailed = repeats ? worth(believed?.details?.confidence) : confidence;
  const { placeId: _place, thingId: _thing, part: _part, ownerId: _owner, ...bare } = what;
  return {
    deedId,
    kind,
    confidence,
    deed: {
      ...(detailed === 0 ? bare : what),
      ...(detailed === 0 || detailed >= confidence
        ? {}
        : { details: { confidence: detailed, ...told } }),
      ...(doer === undefined || doerConfidence === 0
        ? {}
        : { doer: { ...claimed(doer), confidence: doerConfidence, ...told } }),
      ...told,
    },
  };
}

/** A person beats a height, and a height nobody; between two of a kind the surer wins. */
function better(held: BelievedDoer | undefined, next: BelievedDoer | undefined): boolean {
  if (next === undefined) return false;
  if (held === undefined) return true;
  if (next.personId !== undefined)
    return held.personId === undefined || next.confidence > held.confidence;
  return held.personId === undefined && next.confidence > held.confidence;
}

interface HeldDeed {
  readonly confidence: number;
  readonly deed: BelievedDeed;
}

/** How its holder knows the deed itself. */
const partOf = ({ confidence, deed: { source, tellerId, since } }: HeldDeed): BelievedPart => ({
  confidence,
  source,
  ...(tellerId === undefined ? {} : { tellerId }),
  since,
});

/** How its holder knows the place, thing and owner, or undefined when it knows none of them. */
const detailsOf = (held: HeldDeed): BelievedPart | undefined =>
  held.deed.placeId === undefined &&
  held.deed.thingId === undefined &&
  held.deed.ownerId === undefined
    ? undefined
    : (held.deed.details ?? partOf(held));

/** Whether a holder of both means the same person by them, or knows only the same height. */
const sameDoer = (held: BelievedDoer, next: BelievedDoer): boolean =>
  held.personId === next.personId && (held.personId !== undefined || held.height === next.height);

/** What the holder believes once `next` joins what it held, or undefined when it learns nothing. */
function mergeDeeds(held: HeldDeed, next: ObservedDeed): HeldDeed | undefined {
  const before = held.deed;
  const after = next.deed;
  const certain = next.confidence > held.confidence ? next : held;
  const known = better(before.doer, after.doer);
  // The surer account of the place, thing and owner stands; the other fills in what it leaves out.
  const fresher = (detailsOf(next)?.confidence ?? -1) > (detailsOf(held)?.confidence ?? -1);
  const [first, second] = fresher ? [next, held] : [held, next];
  const thing = first.deed.thingId === undefined ? second.deed : first.deed;
  const placeId = first.deed.placeId ?? second.deed.placeId;
  const ownerId = first.deed.ownerId ?? second.deed.ownerId;
  const filled =
    placeId !== first.deed.placeId ||
    thing.thingId !== first.deed.thingId ||
    ownerId !== first.deed.ownerId;
  if (certain === held && !known && !fresher && !filled) return undefined;
  const details = detailsOf(filled ? second : first);
  const whole = partOf(certain);
  const apart =
    details !== undefined &&
    (details.source !== whole.source ||
      details.tellerId !== whole.tellerId ||
      details.confidence < whole.confidence);
  const atRevision = before.atRevision ?? after.atRevision;
  const heard = before.heard ?? (before.placeId === undefined ? after.heard : undefined);
  const doer =
    known && after.doer !== undefined
      ? {
          ...after.doer,
          since:
            before.doer !== undefined && sameDoer(before.doer, after.doer)
              ? before.doer.since
              : after.doer.since,
        }
      : before.doer;
  return {
    confidence: whole.confidence,
    deed: {
      at: before.at,
      ...(atRevision === undefined ? {} : { atRevision }),
      ...(placeId === undefined ? {} : { placeId }),
      ...(heard === undefined ? {} : { heard }),
      ...(thing.thingId === undefined ? {} : { thingId: thing.thingId }),
      ...(thing.part === undefined ? {} : { part: thing.part }),
      ...(ownerId === undefined ? {} : { ownerId }),
      ...(doer === undefined ? {} : { doer }),
      ...(apart ? { details } : {}),
      source: whole.source,
      ...(whole.tellerId === undefined ? {} : { tellerId: whole.tellerId }),
      since: before.since,
    },
  };
}

/**
 * The next revision of the owner's belief about one deed, with no model call, or undefined when
 * learning is off for it, `history` already cites the episode, or it learns nothing it did not
 * hold more surely. `history` is as `reviseBelief` takes it. A deed once believed is never undone by
 * a doubt: a later deed, such as bringing the thing back, is another belief.
 */
export function reviseDeedBelief(
  history: readonly BeliefHistoryRevision[],
  episode: RevisingEpisode,
  ownerActorId: string,
  observed: ObservedDeed,
  policy: BeliefPolicy,
  scope: BeliefScope,
): CognitiveEventDraft | undefined {
  if (!learningOn(policy, ownerActorId)) return undefined;
  const proposition = { subject: observed.deedId, relation: observed.kind, object: ownerActorId };
  checkBeliefHistory(history, beliefIdOf(scope.worldId, ownerActorId, proposition));
  if (history.some(({ payload }) => payload.episodeId === episode.episodeId)) return undefined;
  const last = history.at(-1);
  // Word from someone it does not trust at all tells it nothing, whatever it holds already.
  if (observed.confidence === 0) return undefined;
  const held =
    last === undefined
      ? observed
      : mergeDeeds({ confidence: last.payload.confidence, deed: last.payload.deed! }, observed);
  if (held === undefined) return undefined;
  return beliefRevisionDraft(
    last,
    episode,
    ownerActorId,
    {
      proposition,
      deed: held.deed,
      confidence: held.confidence,
      status: "active",
      evidence: "supports",
      testimony: observed.deed.source === "told",
    },
    policy,
    scope,
  );
}
