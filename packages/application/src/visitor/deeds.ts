import type { ObjectId } from "@clockgrove/contracts";
import {
  type AmountChange,
  type Holder,
  isCharacter,
  type OwningFact,
  ownerOf,
  type PerceivedAct,
  type VisitorAmountFact,
  type WorldState,
} from "@clockgrove/domain";
import {
  type ActDone,
  type BodyLimits,
  bodyLimits,
  containerOpen,
  type DoneDeed,
  goesBack,
  heldByCharacter,
  inventoryMove,
  inventoryRoot,
  isSomeone,
  type MobilityAction,
  ownerToDoers,
  perceiveVisitorDeed,
  perceiveVisitorSpeech,
  perceiveVisitorUse,
  type RecordedUse,
  thingsInside,
  VISITOR_BODY_KIND,
  visitorActHidden,
  visitorAudience,
  visitorFactRecord,
  visitorInventory,
} from "@clockgrove/kernel";
import type { WorldCommandAppend } from "../world-command/types.js";
import { type Held, type VisitorAct, withPerceptions } from "./act.js";
import { beforeDamage, witnessedInjuries } from "./damage.js";
import { VISITOR_COMMONS, VISITOR_MOBILITY, VISITOR_SPEECH } from "./events.js";
import type { PerceiveRecorded, RecordedVisitorEvent } from "./family.js";
import { moveDetail, type Work, witnessedWork } from "./handling.js";

/** The character that did the act because the visitor asked; absent, the visitor did it. */
type Asked = ObjectId | undefined;

/**
 * An act with the state its own event left. It is seen by the light of that, as a visitor there sees
 * it; whose things are, and who has them, is read from the state before.
 */
export interface SettledAct extends VisitorAct {
  readonly after: WorldState;
}

/**
 * The deed a visitor's act did to what is another's, as the act's own event keeps it: whose the
 * thing is and whether the room was lit are read once, so a replay perceives what was perceived.
 * The doer is the character the event names as `asked`, else its attributed persona.
 */
export interface RecordedDeed extends BodyLimits, Omit<DoneDeed, "doerId"> {
  readonly lit: boolean;
  /** The amount the thing was divided from, when it is part of one. */
  readonly partOf?: string;
}

/** An act on a thing that did no deed, kept as a deed is but believed of nobody. */
export interface RecordedAct extends BodyLimits {
  readonly act: Exclude<PerceivedAct, DoneDeed["kind"]>;
  readonly thingId: string;
  readonly partOf?: string;
  readonly lit: boolean;
}

/** What an act's own event says it did: its deeds, and the act itself when that was none. */
export interface RecordedActs {
  readonly work?: Work;
  readonly handling?: ReturnType<typeof moveDetail>;
  readonly exchange?: {
    readonly heard?: readonly string[];
    readonly recipientSeen?: readonly string[];
    readonly spaceId: string;
    readonly seen: readonly string[];
    readonly reduced: readonly string[];
  };
  readonly deeds?: readonly RecordedDeed[];
  readonly did?: RecordedAct;
  /** The amount that what the thing went into or came out of was divided from, when it is part of one. */
  readonly besidePartOf?: string;
}

const at = (act: VisitorAct, id: string) =>
  act.state.entities.find(({ objectId }) => objectId === id);

/** The light an act on `thingId` left, which it is seen by, and the amount that thing is part of. */
function circumstances(act: SettledAct, thingId: string | undefined) {
  const partOf = thingId === undefined ? undefined : at(act, thingId)?.partOf;
  return {
    ...(partOf !== undefined && { partOf }),
    ...bodyLimits(act.policy, act.state),
    lit: !visitorActHidden(act.state, act.spaceId, act, act.policy, act.senses, act.after),
  };
}

function visitorHeight(act: VisitorAct): DoneDeed["height"] {
  const fact = visitorFactRecord(act.installed, VISITOR_BODY_KIND, "height");
  const height = fact?.value;
  if (!fact?.secret && (height === "short" || height === "ordinary" || height === "tall"))
    return height;
  return undefined;
}

/** Hearing the request alone reveals neither a face nor a height. */
export function askerAppearance(act: VisitorAct, holderId: ObjectId) {
  const { seen, reduced } = visitorAudience(act.state, act.spaceId, act, act.perception?.policy);
  const recognized = seen.includes(holderId);
  return {
    recognized,
    height: recognized || reduced.includes(holderId) ? visitorHeight(act) : undefined,
  };
}

function recorded(act: SettledAct, done: Omit<DoneDeed, "doerId">): RecordedDeed {
  const height = visitorHeight(act);
  return { ...done, ...(height && { height }), ...circumstances(act, done.thingId) };
}

/** `deeds`, and `plain` on `thingId` itself when that was none of them, with what lay `beside` it. */
function actsOf(
  act: SettledAct,
  deeds: readonly RecordedDeed[],
  thingId: string,
  plain: RecordedAct["act"] | undefined,
  beside?: string,
): RecordedActs {
  const did =
    plain !== undefined && act.perception && deeds.every(({ inside }) => inside)
      ? { act: plain, thingId, ...circumstances(act, thingId) }
      : undefined;
  if (deeds.length === 0 && !did) return {};
  const besidePartOf = beside === undefined ? undefined : at(act, beside)?.partOf;
  return {
    ...(deeds.length > 0 && { deeds }),
    ...(did && { did }),
    ...(besidePartOf !== undefined && { besidePartOf }),
  };
}

export function actsOfClaim(act: SettledAct, thingId: string) {
  return actsOf(act, [], thingId, "claimed");
}

const doerOf = ({ personaId }: SettledAct, asked: Asked): string => asked ?? personaId;

/**
 * Whose a thing is to whoever does the act: the doer's own, too, when it is the visitor's who asked
 * them. What its owner only lets them use is still that owner's, and `allowed`.
 */
const ownerIn = (act: SettledAct, thingId: string, asked?: Asked) =>
  ownerToDoers(act.state, act.behavior.policy.ownership, thingId, doerOf(act, asked), [
    { kind: "persona", personaId: act.personaId },
    ...(asked === undefined ? [] : [{ kind: "character", objectId: asked } as const]),
  ]);

/** Whether the doer has `id` on it: it holds that, or something that is in the end inside. */
export function onDoer(act: VisitorAct, { holdings }: Held, id: string, asked?: Asked): boolean {
  const held = new Set<string>(
    asked === undefined
      ? visitorInventory(holdings.possessions, act.personaId)
      : [asked, ...heldByCharacter(holdings.possessions, asked)],
  );
  return held.has(
    inventoryRoot(id, (next) =>
      held.has(next) ? undefined : at(act, next)?.containment?.containerId,
    ),
  );
}

/** A lid or tie belongs to the thing it fastens. A room id is not an object id. */
export function forcedEntry(act: SettledAct, latchId: string) {
  if (!act.perception?.policy.deeds) return;
  const on = act.policy.fastenings?.find((item) => item.id === latchId)?.on;
  if (!on) return;
  if ("exit" in on) {
    const owners = act.state.commons?.owners.find(
      ({ spaceId }) => spaceId === on.spaceId,
    )?.personaIds;
    if (owners?.includes(act.personaId)) return;
    const [ownerId, ...housemates] =
      owners?.slice(0, 1) ??
      act.policy.entities
        .filter((item) => item.manner?.home === on.spaceId && item.id !== act.personaId)
        .map(({ id }) => id)
        .sort();
    if (!ownerId) return;
    return {
      spaceId: act.spaceId,
      targetId: `scene:${act.personaId}`,
      deed: recorded(act, {
        kind: "forced",
        ownerId,
        ...(housemates.length && { housemates }),
      }),
    };
  }
  const targetId = on.entityId;
  const { ownerId, ...leave } = ownerIn(act, targetId);
  if (ownerId === undefined || ownerId === act.personaId) return;
  return {
    spaceId: act.spaceId,
    targetId,
    deed: recorded(act, {
      kind: "forced",
      ownerId,
      ...leave,
      thingId: targetId,
    }),
  };
}

/** What a use did: broke, forced open or used up another's thing, or struck a person. */
export function deedOfUse(
  act: SettledAct,
  {
    targetId,
    use,
    after,
    condition,
    lost,
  }: Pick<RecordedUse, "targetId" | "use" | "after" | "condition" | "lost">,
  asked?: Asked,
): RecordedDeed | undefined {
  if (use === "shove")
    return isCharacter(at(act, targetId))
      ? recorded(act, { kind: "shoved", ownerId: targetId })
      : undefined;
  if (!act.perception || targetId === asked) return undefined;
  const target = at(act, targetId);
  const { ownerId, ...leave } = ownerIn(act, targetId, asked);
  // A named use carries an authored receipt. Only its actual effects can establish a deed.
  // One who falls in another's flock is a loss to whoever the flock belongs to.
  if (after === undefined && isSomeone(target) && (!lost || ownerId === targetId))
    return recorded(act, { kind: "shoved", ownerId: targetId });
  const before = target?.useCondition;
  const kind = lost
    ? use !== "strike" && use !== "pry"
      ? "took"
      : "broke"
    : condition?.broken && !before?.broken
      ? "broke"
      : condition?.opened && !before?.opened
        ? "forced"
        : condition?.consumed && !before?.consumed
          ? "took"
          : undefined;
  return kind === undefined || ownerId === undefined || ownerId === doerOf(act, asked)
    ? undefined
    : recorded(act, { kind, ownerId, ...leave, thingId: targetId, ...someOf(act, targetId, lost) });
}

/** Marks a deed done to some of an amount, with the rest still there. */
const someOf = (act: SettledAct, id: string, units?: { readonly quantity: number }) =>
  units && units.quantity < (at(act, id)?.resource?.quantity ?? 0) ? { part: true as const } : {};

/**
 * What tending someone did: food or a bandage is given to them, their own too, for it is used up
 * and so never given back; to show or lead gives nothing.
 */
export function deedOfTending(
  act: SettledAct,
  {
    toolId,
    targetId,
    use,
    toolLost,
  }: Required<Pick<RecordedUse, "toolId" | "targetId" | "use">> & Pick<RecordedUse, "toolLost">,
): RecordedDeed | undefined {
  if (!act.perception || (use !== "feed" && use !== "bind")) return undefined;
  const some = someOf(act, toolId, toolLost);
  return recorded(act, { kind: "gave", ownerId: targetId, thingId: toolId, ...some });
}

/**
 * What changes of amounts did: all of one went in with another, taken, given or put back as a thing
 * that is moved is, and each amount a thing was made from is used up. Dividing moves nothing.
 */
export function actsOfAmounts(
  act: SettledAct,
  held: Held,
  changes: readonly AmountChange[],
): RecordedActs {
  if (!act.perception) return {};
  const deeds = changes.flatMap(({ type, payload }) => {
    if (type === "amount.joined")
      return (
        deedOfMove(act, held, { kind: type, into: payload.toObjectId }, payload.fromObjectId) ?? []
      );
    if (type !== "amount.made") return [];
    return payload.used
      .flatMap((units) => {
        const { objectId: thingId } = units;
        const { ownerId, ...leave } = ownerIn(act, thingId);
        if (ownerId === undefined || ownerId === act.personaId) return [];
        const some = someOf(act, thingId, units);
        return recorded(act, { kind: "took", ownerId, ...leave, thingId, ...some });
      })
      .map((deed, nth) => (nth === 0 ? deed : { ...deed, inside: true as const }));
  });
  const [change] = changes;
  if (change?.type !== "amount.joined") return actsOf(act, deeds, "", undefined);
  // All of it went into the visitor's hands or out of them, or else nothing was picked up or put down.
  const { fromObjectId, toObjectId } = change.payload;
  const had = onDoer(act, held, fromObjectId, undefined);
  const has = onDoer(act, held, toObjectId, undefined);
  const plain = had === has ? undefined : has ? "picked-up" : "put-down";
  return actsOf(act, deeds, fromObjectId, plain, toObjectId);
}

/** A visitor's move of a thing within a room. */
type LocalMove = Exclude<MobilityAction, { kind: "crossSpace" }>;

/** What moving a thing is when it does no deed. A thing handed to someone is always given. */
const PLAIN: Readonly<Record<LocalMove["kind"], RecordedAct["act"] | undefined>> = {
  pickup: "picked-up",
  removeFromContainer: "picked-up",
  drop: "put-down",
  placeInContainer: "put-away",
  give: undefined,
};

/** What moving a thing did, as its event keeps it. */
export function actsOfMove(
  act: SettledAct,
  held: Held,
  action: LocalMove,
  asked?: Asked,
): RecordedActs {
  const deeds = deedsOfMove(act, held, action, asked);
  const beside = "containerId" in action ? action.containerId : undefined;
  return {
    ...actsOf(act, deeds, action.objectId, PLAIN[action.kind], beside),
    ...(act.perception && { handling: moveDetail(act, held, action, asked) }),
  };
}

/**
 * What moving a thing did, to it and then to each thing that went along in plain view inside it: a
 * bag that is nobody's can hold what is another's. A gift is of the whole.
 */
function deedsOfMove(
  act: SettledAct,
  held: Held,
  action: LocalMove,
  asked?: Asked,
): readonly RecordedDeed[] {
  const inside = thingsInside(act.state, action.objectId, (container) =>
    containerOpen(act.policy.mobility, container),
  );
  return [
    deedOfMove(act, held, action, action.objectId, asked) ?? [],
    inside.flatMap((thingId) => {
      const deed = deedOfMove(act, held, action, thingId, asked);
      return deed === undefined || deed.kind === "gave" ? [] : { ...deed, inside: true as const };
    }),
  ].flat();
}

/** All of an amount going in with another, as a move of it into that. */
type Joining = { readonly kind: "amount.joined"; readonly into: ObjectId };

/** What moving a thing did to `thingId`: took another's, gave it, or gave it back to its owner. */
function deedOfMove(
  act: SettledAct,
  held: Held,
  action: LocalMove | Joining,
  thingId: string,
  asked?: Asked,
): RecordedDeed | undefined {
  if (!act.perception) return undefined;
  const doerId = doerOf(act, asked);
  const { ownerId, ...leave } = ownerIn(act, thingId, asked);
  const own = ownerId === undefined || ownerId === doerId;
  // What the doer already had on it, it took before, however it carries it now.
  const taken = () =>
    own ? undefined : recorded(act, { kind: "took", ownerId, ...leave, thingId });
  const returnsTo = (destination: string | Holder) => {
    const { ownership } = act.behavior.policy;
    return goesBack(
      act.state,
      ownership,
      ownerOf(act.state, ownership, thingId)?.owner,
      typeof destination === "string"
        ? ownerOf(act.state, ownership, destination)?.owner
        : destination,
    );
  };
  const handedTo = (to: string | undefined, destination: string | Holder) => {
    if (to === undefined || to === doerId) return undefined;
    return !own && returnsTo(destination)
      ? recorded(act, { kind: "returned", ownerId, thingId })
      : recorded(act, { kind: "gave", ownerId: to, thingId });
  };
  const setDown = () =>
    !own && at(act, ownerId)?.spaceId === act.spaceId
      ? recorded(act, { kind: "returned", ownerId, thingId })
      : undefined;
  switch (action.kind) {
    case "pickup":
    case "removeFromContainer":
    case "placeInContainer": {
      const move = inventoryMove(action, (id) => onDoer(act, held, id, asked));
      if (move === "take") return taken();
      if (move !== "put" || action.kind !== "placeInContainer") return undefined;
      const to = ownerIn(act, action.containerId, asked).ownerId;
      return to === undefined && onDoer(act, held, thingId, asked)
        ? setDown()
        : handedTo(to, action.containerId);
    }
    case "drop":
      return setDown();
    case "amount.joined": {
      const { ownerId: to } = ownerIn(act, action.into, asked);
      const has = onDoer(act, held, thingId, asked);
      if (to === undefined || onDoer(act, held, action.into, asked))
        return has ? undefined : taken();
      // What the doer has not on it is only put together where it lies, or taken to give away.
      return has || own ? handedTo(to, action.into) : returnsTo(action.into) ? undefined : taken();
    }
    case "give":
      return handedTo(
        action.recipient.kind === "character"
          ? action.recipient.objectId
          : action.recipient.personaId,
        action.recipient,
      );
  }
}

/** How what a recorded act did is perceived; the act's `loud` uses are heard as well as seen. */
export function perceiveDeeds(
  {
    eventId,
    commandId,
    attribution,
    payload,
  }: Pick<RecordedVisitorEvent, "eventId" | "commandId" | "attribution" | "payload">,
  { deeds = [], did, handling }: RecordedActs,
  where: {
    readonly type?: "visitor.fastening" | typeof VISITOR_MOBILITY | typeof VISITOR_COMMONS;
    readonly targetId: string;
    readonly spaceId: string;
  },
  clash = false,
): PerceiveRecorded {
  const asked = (payload as { readonly asked?: string }).asked;
  const doerId = asked ?? attribution?.personaId;
  if (doerId === undefined && deeds.length > 0)
    throw new TypeError("a visitor's deed names no doer");
  return (state, policy, options) =>
    perceiveVisitorDeed(
      state,
      {
        ...where,
        ...(handling && {
          handling,
          witnesses:
            (payload as { work?: Work }).work?.seen ??
            (payload as { witnesses: readonly string[] }).witnesses,
        }),
        eventId,
        commandId,
        withoutSight: (did ?? deeds[0])?.withoutSight,
        withoutHearing: (did ?? deeds[0])?.withoutHearing,
        deeds: deeds.map(
          ({
            withoutSight: _eyes,
            withoutHearing: _ears,
            lit: _lit,
            partOf: _of,
            height,
            ...deed
          }) => ({
            ...deed,
            ...(!asked && height && { height }),
            doerId: doerId!,
          }),
        ),
        // One act is done in one light.
        clash,
        lit: clash || did?.lit === true || deeds.some(({ lit }) => lit),
        audible: clash || where.type === undefined || where.type === "visitor.fastening",
      },
      policy,
      options,
    );
}

/** What a recorded claim, move or change of amounts did, seen by those with the light to see them. */
export function recoverActs(event: RecordedVisitorEvent): PerceiveRecorded | undefined {
  const damage = (event.payload as { damage?: readonly unknown[] }).damage;
  const deeds = recoverDeeds(event);
  return damage ? witnessedInjuries(event, damage, deeds) : deeds;
}
function recoverDeeds(event: RecordedVisitorEvent): PerceiveRecorded | undefined {
  const acts = event.payload as RecordedActs;
  const { handling, exchange } = acts;
  if (handling && exchange) {
    const recipientSeen = exchange.recipientSeen && new Set(exchange.recipientSeen);
    return (state, policy, options) =>
      perceiveVisitorSpeech(
        state,
        {
          type: event.type,
          eventId: event.eventId,
          commandId: event.commandId,
          spaceId: exchange.spaceId,
          handling,
          observers: [
            ...[...exchange.seen, ...exchange.reduced].map((observerId, index) => ({
              reducedSight: index >= exchange.seen.length,
              recipientUnseen: !!recipientSeen && !recipientSeen.has(observerId),
              observerId,
              modality: "sight" as const,
              reasonCode: "space-contents" as const,
            })),
            ...(exchange.heard ?? []).map((observerId) => ({
              observerId,
              modality: "sound" as const,
              reasonCode: "space-contents" as const,
            })),
          ],
        },
        policy,
        options,
      );
  }
  const { action, fact, prior } = event.payload as {
    readonly prior?: readonly unknown[];
    /** What a move moved. */
    readonly action?: { readonly objectId: string };
    readonly fact?: VisitorAmountFact | OwningFact;
  };
  if (fact?.action === "amounts" && fact.clash) {
    const { spaceId, left } = fact.clash;
    return perceiveDeeds(
      event,
      {},
      { type: VISITOR_COMMONS, spaceId, targetId: left.objectId },
      true,
    );
  }
  if (!acts.deeds && !acts.did) return undefined;
  const change = fact?.action === "amounts" ? fact.changes[0] : undefined;
  // What went in with another, or was used up, may be gone: it was done at what it went into.
  const targetId =
    change?.type === "amount.joined"
      ? change.payload.toObjectId
      : change?.type === "amount.made"
        ? change.payload.made.objectId
        : fact?.action === "own-pass"
          ? fact.objectId
          : action?.objectId;
  return (state, policy, options) => {
    // The owner can see the return even when the thing breaks on impact.
    if (prior) state = beforeDamage(state, { prior });
    const spaceId = state.entities.find(({ objectId }) => objectId === targetId)?.spaceId;
    if (targetId === undefined || spaceId === undefined) return undefined;
    const type: typeof VISITOR_COMMONS | typeof VISITOR_MOBILITY =
      event.type === VISITOR_COMMONS ? VISITOR_COMMONS : VISITOR_MOBILITY;
    return perceiveDeeds(event, acts, { type, targetId, spaceId })(state, policy, options);
  };
}

/**
 * What a visitor's recorded act did, for the rules that read it: each act with the thing, what that is
 * part of and whose it was or is now, and for the first what the thing went into or came out of, and
 * what that is part of.
 */
export function visitorActsDone(payload: unknown): readonly ActDone[] {
  const { deed, deeds, did, besidePartOf, action, fact } = payload as RecordedActs & {
    readonly deed?: RecordedDeed;
    readonly action?: { readonly containerId?: string };
    readonly fact?: Partial<VisitorAmountFact>;
  };
  const change = fact?.changes?.[0];
  const beside = change?.type === "amount.joined" ? change.payload.toObjectId : action?.containerId;
  const about = (...ids: readonly (string | undefined)[]) => ids.flatMap((id) => id ?? []);
  return [
    ...(did ? [{ act: did.act, about: about(did.thingId, did.partOf, beside, besidePartOf) }] : []),
    ...(deeds ?? (deed ? [deed] : [])).map(({ kind, ownerId, thingId, partOf, inside }) => ({
      act: kind,
      about: about(ownerId, thingId, partOf, ...(inside ? [] : [beside, besidePartOf])),
      ...(inside && { inside }),
    })),
  ];
}

/** The committed events of `append` that say what they did, as the residents about them perceived it. */
export function perceivingActs(
  act: VisitorAct,
  append: WorldCommandAppend,
  state: WorldState,
): WorldCommandAppend {
  const { commandId, attribution } = act;
  if (append.events.some((event) => event.type === VISITOR_SPEECH))
    return act.perceiveEvents(append);
  const seen = append.events.flatMap((event) => {
    if (
      event.type !== VISITOR_MOBILITY &&
      event.type !== VISITOR_COMMONS &&
      event.type !== "visitor.brought"
    )
      return [];
    const perceive = recoverActs({ ...event, commandId, attribution });
    return perceive ? [{ perceive, payload: event.payload as { readonly revision: string } }] : [];
  });
  if (seen.length === 0) return append;
  return withPerceptions(act, append, state, (policy, options) =>
    // Each is perceived at its own revision, as a replay perceives it.
    seen.flatMap(
      ({ perceive, payload: { revision } }) =>
        perceive({ ...state, revision: BigInt(revision) }, policy, options) ?? [],
    ),
  );
}

/** How a recorded use is perceived: by the deed it did, else as the sound of it at its target. */
export function perceiveUse(
  event: Omit<RecordedVisitorEvent, "type">,
  {
    targetId,
    spaceId,
    deed,
  }: { readonly targetId: string; readonly spaceId: string; readonly deed?: RecordedDeed },
): PerceiveRecorded {
  const { work } = event.payload as { work?: Work };
  if (deed)
    return perceiveDeeds(
      event,
      { ...(work && { handling: work.handling }), deeds: [deed] },
      { targetId, spaceId },
    );
  const { eventId, commandId } = event;
  return witnessedWork({ ...event, type: "visitor.use" }, (state, policy, options) =>
    perceiveVisitorUse(
      state,
      { commandId, eventId, targetId, spaceId, ...(work && { visibleUse: work }) },
      policy,
      options,
    ),
  )!;
}

/** The committed use in `append`, as the residents about it perceived it. */
export function perceivingUse(
  act: VisitorAct,
  append: WorldCommandAppend,
  state: WorldState,
): WorldCommandAppend {
  const event = append.events.find(({ eventId }) => eventId === act.eventId);
  if (!event) return append;
  const recorded = { ...event, commandId: act.commandId, attribution: act.attribution };
  const perceive = perceiveUse(recorded, event.payload as Parameters<typeof perceiveUse>[1]);
  return withPerceptions(
    act,
    append,
    state,
    (policy, options) => perceive(state, policy, options) ?? [],
  );
}
