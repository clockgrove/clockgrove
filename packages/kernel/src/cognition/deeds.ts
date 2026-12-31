// package-export: *

import {
  type BeliefRevisedPayload,
  type BelievedDeed,
  type BelievedDoer,
  type BelievedPart,
  type ClaimedDoer,
  type CognitiveEventDraft,
  DEED_FACTS,
  DEED_POLICY_TYPE,
  type DeedClaim,
  type DeedFact,
  type DeedHeight,
  type DeedKind,
  type DeedPolicy,
  type DeedSource,
  decodeDeedPolicy,
  type ObjectId,
  type PerceptionRecordedPayload,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  entitiesInside,
  findEntity,
  type Holder,
  ownerId as idOfOwner,
  isAllowed,
  type OwnershipPolicy,
  ownerOf,
  owns,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { canonicalBytes } from "../canonical.js";
import { sha256Hex } from "../perception/sha256.js";
import { goesBack } from "../returns.js";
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
 * `["deed", worldId, sourceEventId]`, so all who believe something of it mean the same deed. What
 * the event did to a thing inside the one it moved is a deed apart, whose hash ends in that thing's
 * ID. Each additional resident of a forced home likewise gets a distinct deed by resident ID.
 * A story of a deed that never was names any source of its own.
 */
export function deedIdOf(worldId: string, sourceEventId: string, additionalId?: string): string {
  const named = [
    "deed",
    worldId,
    sourceEventId,
    ...(additionalId === undefined ? [] : [additionalId]),
  ];
  return `deed:${sha256Hex(canonicalBytes(named))}`;
}

/** A deed as it was truly done. No character reads one: each observes it (`observeDeed`). */
export interface DoneDeed {
  readonly height?: DeedHeight;
  readonly kind: DeedKind;
  readonly doerId: string;
  /** Whose thing or person it was; for a gift, who it was given to. */
  readonly ownerId: string;
  /** Other residents wronged by the same forced door. */
  readonly housemates?: readonly string[];
  /** Whoever owns the thing had said the doer may. */
  readonly allowed?: true;
  /** Absent for a deed done to a person. */
  readonly thingId?: string;
  readonly part?: true;
  /** What a thing given or put back went to: its receiver, or something of theirs. */
  readonly intoId?: string;
  /** It went along with another: inside the thing the event moved, or used up beside it. */
  readonly inside?: true;
}

/** Whether an entity is someone: it has needs of its own, or can be talked with. */
export const isSomeone = (entity: WorldEntity | undefined): boolean =>
  entity?.actor !== undefined || entity?.conversationMode !== undefined;

const entityOf = (state: WorldState, id: string | undefined): WorldEntity | undefined =>
  id === undefined ? undefined : findEntity(state.entities, id);

/**
 * Whose a thing is, as a deed names them ([ownership](../../../domain/docs/ownership.md)): who the
 * thing's own record or the pack says, else the character that has it on it. Undefined for nobody.
 */
export function ownerOfThing(
  state: WorldState,
  policy: OwnershipPolicy | undefined,
  thingId: string,
): string | undefined {
  const owner = ownerOf(state, policy, thingId)?.owner;
  return owner ? idOfOwner(owner) : undefined;
}

/**
 * Whose a thing is to those who act on it together: `doerId`'s own when one of them or their household
 * owns it, else its owner's, and `allowed` when that owner said yes to every one of them.
 */
export function ownerToDoers(
  state: WorldState,
  policy: OwnershipPolicy | undefined,
  thingId: string,
  doerId: string,
  doers: readonly Holder[],
): { readonly ownerId?: string; readonly allowed?: true } {
  const found = ownerOf(state, policy, thingId);
  if (!found?.owner) return {};
  const { owner } = found;
  if (doers.some((who) => owns(state, policy, owner, who))) return { ownerId: doerId };
  return {
    ownerId: idOfOwner(owner),
    ...(doers.every((who) => isAllowed(found, who)) && { allowed: true as const }),
  };
}

/** The character that has `id` on it, through whatever holds it; a character has itself. */
function keeperOf(state: WorldState, id: string | undefined): string | undefined {
  const passed = new Set<string>();
  let entity = entityOf(state, id);
  while (entity !== undefined && !isSomeone(entity) && !passed.has(entity.objectId)) {
    passed.add(entity.objectId);
    const { heldBy, containment } = entity;
    entity = entityOf(
      state,
      heldBy?.kind === "character" ? heldBy.objectId : containment?.containerId,
    );
  }
  return isSomeone(entity) ? entity?.objectId : undefined;
}

/** All that is inside `thingId`, however deep, through each container that `opens` lets one see in. */
export function thingsInside(
  state: WorldState,
  thingId: string,
  opens: (container: WorldEntity) => boolean = () => true,
): string[] {
  const within = new Set([thingId]);
  for (const id of within) {
    const holder = entityOf(state, id);
    if (holder === undefined || !opens(holder)) continue;
    for (const objectId of [...entitiesInside(state.entities, id)].sort()) within.add(objectId);
  }
  within.delete(thingId);
  return [...within];
}

/**
 * The IDs of the transfers among `events` that settled a trade, which both sides agreed to: the two
 * its `trade.settled` follows in the same command. Only a journal from before a settlement held all that
 * moved has such transfers (`packages/domain/src/trades.ts`).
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
 * The deeds a committed event did: what it did to the thing it names, then to each thing that went
 * along inside it, for a bag that is nobody's can hold what is another's, or that was used up with
 * it. A gift is of the whole.
 */
export function deedsOfEvent(
  before: WorldState,
  event: WorldEvent,
  policy: OwnershipPolicy | undefined,
): readonly DoneDeed[] {
  const whole = deedOfEvent(before, event, policy);
  const deeds = whole === undefined ? [] : [whole];
  const along =
    event.type === "amount.made"
      ? event.payload.used.slice(1).map(({ objectId }) => objectId)
      : event.type === "order.tried"
        ? event.payload.fetched && thingsInside(before, event.payload.fetched)
        : CARRIES.has(event.type) &&
          thingsInside(before, (event.payload as { readonly objectId: string }).objectId);
  for (const id of along || []) {
    const deed = deedOfEvent(before, event, policy, id);
    if (deed !== undefined && deed.kind !== "gave") deeds.push({ ...deed, inside: true });
  }
  return deeds;
}

/**
 * The deed a committed event did, or undefined: a character ate of, took from, took away or did
 * away with what is another's, gave another something, or put another's thing back where that
 * other keeps things. `before` is the state the event met. The caller passes over a trade's
 * transfers (`agreedTransfers`). With `alongId`, the deed done to that thing beside the first.
 */
function deedOfEvent(
  before: WorldState,
  event: WorldEvent,
  policy: OwnershipPolicy | undefined,
  alongId?: string,
): DoneDeed | undefined {
  if (event.type === "lift.raised" || event.type === "lift.set-down")
    return deedOfLift(before, event, policy, alongId ?? event.payload.objectId);
  let doerId: string | undefined = event.attribution.effectiveActorId;
  let thingId: string;
  let into: string | undefined;
  let kind: DeedKind = "took";
  let part = false;
  /** The player who sent whoever did it: what is theirs is fetched for them. */
  let sentBy: string | undefined;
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
    case "amount.joined":
      thingId = event.payload.fromObjectId;
      into = event.payload.toObjectId;
      break;
    case "amount.made": {
      const { actorId, used } = event.payload;
      const from = used.find(({ objectId }) => objectId === alongId) ?? used[0]!;
      doerId = actorId;
      thingId = from.objectId;
      part = leavesSome(before, thingId, from.quantity);
      break;
    }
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
    case "belief.acted": {
      const { actorId, objectId, placeId, outcome } = event.payload;
      if (outcome !== "taken" && outcome !== "put") return undefined;
      doerId = actorId;
      thingId = objectId;
      into = outcome === "taken" ? actorId : placeId;
      break;
    }
    case "resident.took":
    case "resident.gave":
    case "resident.dropped":
      doerId = event.payload.actorId;
      thingId = event.payload.objectId;
      into =
        event.type === "resident.gave"
          ? event.payload.recipientId
          : event.type === "resident.took"
            ? doerId
            : undefined;
      break;
    case "order.tried": {
      const { orderId, objectId, fetched } = event.payload;
      if (fetched === undefined) return undefined;
      doerId = objectId;
      thingId = fetched;
      into = objectId;
      sentBy = before.orders?.find((order) => order.orderId === orderId)?.personaId;
      break;
    }
    case "object.retired":
      thingId = event.payload.objectId;
      kind = "broke";
      break;
    default:
      return undefined;
  }
  thingId = alongId ?? thingId;
  if (doerId === undefined || !isSomeone(entityOf(before, doerId))) return undefined;
  if (thingId === doerId) return undefined;
  const doers: readonly Holder[] = [
    { kind: "character", objectId: doerId as ObjectId },
    ...(sentBy === undefined
      ? []
      : [{ kind: "persona", personaId: sentBy as WorldPersonaId } as const]),
  ];
  // What is its household's is its own to do as it likes with; what it may only use is still another's.
  const { ownerId, allowed } = ownerToDoers(before, policy, thingId, doerId, doers);
  // What goes into anything the doer carries is with the doer, whosever the bag is.
  const kept = into !== undefined && keeperOf(before, into) === doerId;
  const taker = into === undefined ? undefined : kept ? doerId : ownerOfThing(before, policy, into);
  const share = part ? { part: true as const } : {};
  if (taker !== undefined && taker !== doerId) {
    const keeper = keeperOf(before, thingId);
    if (taker === keeper) return undefined;
    const returned =
      ownerId !== undefined &&
      ownerId !== doerId &&
      goesBack(
        before,
        policy,
        ownerOf(before, policy, thingId)?.owner,
        ownerOf(before, policy, into!)?.owner,
      );
    // To put a neighbour's two heaps together where they lie gives nothing back.
    if (event.type === "amount.joined" && returned && keeper !== doerId) return undefined;
    // One who hands on a third's thing still took it, and that is the graver deed, unless they had it
    // already by that third's yes.
    if (ownerId === undefined || ownerId === doerId || returned || (allowed && keeper === doerId))
      return {
        kind: returned ? "returned" : "gave",
        doerId,
        ownerId: returned ? ownerId : taker,
        thingId,
        intoId: into!,
        ...share,
      };
  }
  if (ownerId === undefined || ownerId === doerId) return undefined;
  // Only relinquishing a load counts. Rearranging loose things in the room earns nothing.
  if (
    taker === undefined &&
    (event.type === "resident.dropped" ||
      event.type === "containment.put" ||
      event.type === "containment.transferred" ||
      (event.type === "belief.acted" && event.payload.outcome === "put")) &&
    keeperOf(before, thingId) === doerId &&
    entityOf(before, ownerId)?.spaceId === entityOf(before, doerId)?.spaceId
  )
    return { kind: "returned", doerId, ownerId, thingId, ...(into && { intoId: into }) };
  if (event.type === "containment.put" && taker !== doerId) return undefined;
  // Nor is moving or setting down what the doer already has on it: it took that before.
  if (MOVES.has(event.type) && keeperOf(before, thingId) === doerId) return undefined;
  return { kind, doerId, ownerId, thingId, ...share, ...(allowed && { allowed }) };
}

/**
 * What several did who took a thing up between them, or set it down before whoever it belongs to. It
 * is told of the asker on lifting and the one who lets go on release, unless any bearer owns it.
 */
function deedOfLift(
  before: WorldState,
  { type, payload }: Extract<WorldEvent, { type: "lift.raised" | "lift.set-down" }>,
  policy: OwnershipPolicy | undefined,
  thingId: string,
): DoneDeed | undefined {
  const { bearers, objectId } = payload;
  const doerId = idOfOwner(type === "lift.set-down" ? payload.by : bearers[0]!);
  const { ownerId, ...leave } = ownerToDoers(before, policy, thingId, doerId, bearers);
  if (ownerId === undefined || ownerId === doerId) return undefined;
  if (type === "lift.raised") return { kind: "took", doerId, ownerId, thingId, ...leave };
  return entityOf(before, ownerId)?.spaceId === entityOf(before, objectId)?.spaceId
    ? { kind: "returned", doerId, ownerId, thingId }
    : undefined;
}

/** The events that move a thing with all that is inside it, and those that move a thing at all. */
const CARRIES: ReadonlySet<string> = new Set([
  "resident.took",
  "resident.gave",
  "resident.dropped",
  "belief.acted",
  "containment.put",
  "containment.removed",
  "containment.transferred",
  "lift.raised",
  "lift.set-down",
]);
const MOVES: ReadonlySet<string> = new Set([...CARRIES, "amount.joined", "resource.transferred"]);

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
export function audibleDeed(kind: DeedKind, remote: boolean) {
  return kind === "forced" || kind === "broke" || (kind === "shoved" && !remote) ? kind : undefined;
}

/** The senses that tell a deed was done, or that something was, but never who or what. */
const BLIND: ReadonlySet<string> = new Set(["sound", "smell", "touch"]);

/** Whether a sense tells that a deed was done without naming who or what. */
export const namesNobody = (modality: string): boolean => BLIND.has(modality);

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
  if (!namesNobody(modality) || observerId === doerId) return perceived;
  const own = (id: string | null) => (id === observerId ? id : null);
  return { ...perceived, actorId: own(perceived.actorId), targetId: own(perceived.targetId) };
}

/**
 * What `perception` of a deed done in `placeId` lets its owner believe, or undefined when its
 * senses cannot tell that a deed was done. In full sight it knows what was done, to what, whose it
 * was and who did it; in poor sight, only that it was done there. A sound tells the kind of a noisy
 * deed and, in the same room, the place; from another room, only where the hearer stood and which
 * way it came from. It never tells who. What went along inside a thing is told only by clear sight. One who is shoved knows it was itself. No other sense tells
 * a deed from an act on one's own things. With `doerKnown` false, whoever did it was out of the
 * observer's sight.
 */
export function observeDeed(
  done: DoneDeed,
  worldId: string,
  placeId: string,
  perception: PerceptionRecordedPayload,
  { confidence: sure }: DeedPolicy,
  doerKnown = true,
  silhouette = false,
): ObservedDeed | undefined {
  const observerId = perception.provenance.ownerActorId;
  const { perceived, modality, detailLevel } = perception;
  const { kind, doerId, ownerId, allowed, thingId, part, inside } = done;
  if (perceived === undefined || detailLevel === "none" || observerId === doerId) return undefined;
  if (inside && (modality !== "sight" || detailLevel === "reduced")) return undefined;
  const at = perceived.simulationTime;
  const known = (source: DeedSource, confidence: number, rest: Partial<BelievedDeed>) => ({
    deedId: deedIdOf(worldId, perception.sourceEventId, inside && thingId),
    kind,
    confidence,
    deed: { at, atRevision: perception.sourceRevision, ...rest, source, since: at },
  });
  if (modality === "sight") {
    if (detailLevel === "reduced")
      return known("seen", sure.seen, {
        placeId,
        ...(silhouette &&
          done.height && {
            doer: { height: done.height, confidence: sure.seen, source: "seen", since: at },
          }),
      });
    return known("seen", sure.seen, {
      placeId,
      ...(thingId === undefined ? {} : { thingId }),
      ...(part === undefined ? {} : { part }),
      ownerId,
      ...(allowed && { allowed }),
      ...(doerKnown && {
        doer: { personId: doerId, confidence: sure.seen, source: "seen", since: at },
      }),
    });
  }
  if (modality !== "sound") return undefined;
  if (perceived.spaceId !== placeId)
    return audibleDeed(kind, true)
      ? known("heard", sure.heard, {
          // The kernel carries a sound through one exit, so the way it came is the room next door.
          heard: { at: perceived.spaceId, distance: 1, way: placeId },
        })
      : undefined;
  return audibleDeed(kind, false)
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
  const held = speakerBelief?.confidence;
  const confidence = worth(held);
  const {
    placeId: _place,
    heard: _heard,
    thingId: _thing,
    part,
    ownerId: _owner,
    allowed,
    ...bare
  } = what;
  // A fact it repeats as it holds it is worth no more than how it came to know that one.
  const facts: Partial<Record<DeedFact, unknown>> = {};
  const details: Partial<Record<DeedFact, BelievedPart>> = {};
  for (const fact of DEED_FACTS) {
    if (claim[fact] === undefined) continue;
    const repeated = sameFact(claim, believed, fact);
    const sure = worth((repeated ? believed?.details?.[fact] : undefined)?.confidence ?? held);
    if (sure === 0) continue;
    facts[fact] = claim[fact];
    if (sure !== confidence) details[fact] = { confidence: sure, ...told };
  }
  return {
    deedId,
    kind,
    confidence,
    deed: {
      ...bare,
      ...(facts as Pick<DeedClaim, DeedFact>),
      ...(facts.thingId === undefined || part === undefined ? {} : { part }),
      ...(facts.ownerId === undefined || allowed === undefined ? {} : { allowed }),
      ...(Object.keys(details).length === 0 ? {} : { details }),
      ...(doer === undefined || doerConfidence === 0
        ? {}
        : { doer: { ...claimed(doer), confidence: doerConfidence, ...told } }),
      ...told,
    },
  };
}

/** Whether both accounts say the same of one fact. */
function sameFact(
  one: Pick<DeedClaim, DeedFact>,
  other: Pick<DeedClaim, DeedFact> | undefined,
  fact: DeedFact,
): boolean {
  if (fact !== "heard") return one[fact] === other?.[fact];
  const [here, there] = [one.heard, other?.heard];
  return here?.at === there?.at && here?.distance === there?.distance && here?.way === there?.way;
}

/** A person beats a height, and a height nobody; between two of a kind the surer wins. */
function better(held: BelievedDoer | undefined, next: BelievedDoer | undefined): boolean {
  if (next === undefined) return false;
  if (held === undefined) return true;
  if (next.personId !== undefined)
    return held.personId === undefined || next.confidence > held.confidence;
  return held.personId === undefined && next.confidence > held.confidence;
}

/** What a holder believes of one deed. */
export interface HeldDeed {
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

/** How its holder knows one fact of the deed, or undefined when it does not. */
const factOf = (held: HeldDeed, fact: DeedFact): BelievedPart | undefined =>
  held.deed[fact] === undefined ? undefined : (held.deed.details?.[fact] ?? partOf(held));

/** Whether a holder of both means the same person by them, or knows only the same height. */
const sameDoer = (held: BelievedDoer, next: BelievedDoer): boolean =>
  held.personId === next.personId && (held.personId !== undefined || held.height === next.height);

/** Whether two accounts of a deed name different things. */
const otherThing = (one: BelievedDeed, other: BelievedDeed): boolean =>
  one.thingId !== undefined && other.thingId !== undefined && one.thingId !== other.thingId;

/** What the holder believes once `next` joins what it held, or undefined when it learns nothing. */
function mergeDeeds(held: HeldDeed, next: ObservedDeed): HeldDeed | undefined {
  const before = held.deed;
  const after = next.deed;
  const certain = next.confidence > held.confidence ? next : held;
  const known = better(before.doer, after.doer);
  const whole = partOf(certain);
  // Each fact stands by the surer account of it, and keeps how that account came to know it.
  const facts: Partial<Record<DeedFact, unknown>> = {};
  const details: Partial<Record<DeedFact, BelievedPart>> = {};
  const taken = new Set<DeedFact>();
  for (const fact of DEED_FACTS) {
    const [mine, theirs] = [factOf(held, fact), factOf(next, fact)];
    // Where a sound came from adds nothing to a place known as surely.
    const rival = mine ?? (fact === "heard" ? factOf(held, "placeId") : undefined);
    if (
      fact === "ownerId" && otherThing(before, after)
        ? // Whose it was goes with the thing it was said of.
          taken.has("thingId")
        : theirs !== undefined && (rival === undefined || theirs.confidence > rival.confidence)
    )
      taken.add(fact);
    const takes = taken.has(fact);
    const part = takes ? theirs : mine;
    if (part === undefined) continue;
    facts[fact] = (takes ? after : before)[fact];
    if (
      part.source !== whole.source ||
      part.tellerId !== whole.tellerId ||
      part.confidence !== whole.confidence
    )
      details[fact] =
        takes && mine !== undefined && sameFact(before, after, fact)
          ? { ...part, since: mine.since }
          : part;
  }
  if (certain === held && !known && taken.size === 0) return undefined;
  const { part } = taken.has("thingId") ? after : before;
  const { allowed } = taken.has("ownerId") ? after : before;
  const atRevision = before.atRevision ?? after.atRevision;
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
      ...(facts as Pick<DeedClaim, DeedFact>),
      ...(part === undefined ? {} : { part }),
      ...(facts.ownerId === undefined || allowed === undefined ? {} : { allowed }),
      ...(doer === undefined ? {} : { doer }),
      ...(Object.keys(details).length === 0 ? {} : { details }),
      source: whole.source,
      ...(whole.tellerId === undefined ? {} : { tellerId: whole.tellerId }),
      since: before.since,
    },
  };
}

/** What the holder believes after `observed`, or undefined when it would learn nothing. */
export function learnDeed(
  held: HeldDeed | undefined,
  observed: ObservedDeed,
): HeldDeed | undefined {
  // Word from someone it does not trust at all tells it nothing, whatever it holds already.
  if (observed.confidence === 0) return undefined;
  return held === undefined ? observed : mergeDeeds(held, observed);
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
  const held = learnDeed(
    last && { confidence: last.payload.confidence, deed: last.payload.deed! },
    observed,
  );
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
