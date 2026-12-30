import type {
  ObjectId,
  SimTimeMs,
  SpaceId,
  SpatialFrameId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import {
  isCharacter,
  MAX_ORDER_RUNNERS,
  MAX_ORDER_STOPS,
  movementCompletionTime,
  ORDER_LIFE_MS,
  type OrderStop,
  type OrderTarget,
  type OrderTask,
  type OrderWord,
  openExchanges,
  orderCarriedBy,
  orderHome,
  orderPlace,
  relocated,
  roomForOrder,
  visitorNameKey,
  type WorldEntity,
  type WorldOrder,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
import { usableCondition } from "../ash.js";
import { isSightless } from "../body-senses.js";
import {
  busyWith,
  characterHere,
  climbDenial,
  heldByCharacter,
  LATER_MS,
  mannerOf,
  namesThing,
  onLead,
  personName,
  promisedDenial,
  staysInRoom,
} from "../characters.js";
import { ownersOf } from "../commons-map.js";
import type { VisitorFamily } from "../family.js";
import { passageHeld } from "../fastenings.js";
import { seenHidden } from "../knowledge.js";
import { bearingDenial } from "../lifts.js";
import { visitorRoomSight } from "../light.js";
import { bodyKind, bodyOf, thingName, wayDenial } from "../loads.js";
import type { VisitorMap } from "../map.js";
import { decideVisitorMobility } from "../mobility.js";
import { visitorMatches, visitorQuestion } from "../names.js";
import type { InstalledMap, MobilityState, Visitor } from "../possessions.js";
import { visitorHandle, visitorItemById } from "../things.js";
import { exitDenial } from "../ways.js";

/** What a visitor asks to have done; `objectId` is their word for the thing or person, id or name. */
export type AskedTask =
  | { readonly kind: "find" | "take"; readonly objectId: string }
  | { readonly kind: "tell"; readonly objectId: string; readonly text: string };

/** An order as a visitor gives it: where to, what to do there, and how word is to come back. */
export interface AskedOrder {
  /** The place by its id or its name. */
  readonly place: string;
  readonly task: AskedTask;
  readonly word: OrderWord;
}

const refuse = <C extends string>(code: C, reason: string) =>
  ({ ok: false, code, reason }) as const;

/** Everything a word for a far thing or person could mean, in pack order. */
const calledSo = (policy: VisitorMap, named: string) =>
  [policy.entities, policy.brought ?? [], policy.heaps ?? []].flatMap((items) =>
    items.filter(
      (item) =>
        item.id === named ||
        visitorHandle(policy, item) === named ||
        visitorNameKey(item.name) === visitorNameKey(named),
    ),
  );

type Knower = Pick<Visitor, "personaId" | "senses">;

/** Whether a visitor may know of a far thing or person: one hidden from them they must have found. */
const knowsOf = (
  { personaId, senses }: Knower,
  { id, discoverBy, group }: VisitorMap["entities"][number],
) => (!discoverBy && !group) || seenHidden(senses && { personaId, senses }, id, false);

/**
 * What a visitor's word for a far thing or person may mean. One hidden from them, which they have not
 * found, is not among them: a character is no way to try out its name, nor its id.
 */
const meantBy = (policy: VisitorMap, visitor: Knower, named: string): readonly ObjectId[] =>
  calledSo(policy, named)
    .filter((item) => knowsOf(visitor, item))
    .map(({ id }) => id as ObjectId);

/** What deciding an order for `named` may read, wherever it is. */
export const orderNames = (policy: VisitorMap, named: string): readonly string[] => [
  ...calledSo(policy, named).map(({ id }) => id),
  ...orderRunners(policy),
];

/** Those the pack lets run with word: whoever heeds being asked to go. */
const orderRunners = ({ entities }: VisitorMap): readonly string[] =>
  entities.flatMap(({ id, manner }) => (manner?.heeds?.includes("go") ? [id] : []));

/** A stop, and the exit that leads there from the one before. */
type Leg = OrderStop & { readonly exit: Exit };
type Exit = VisitorMap["spaces"][number]["exits"][number];

const stopsOf = (way: readonly Leg[]): readonly OrderStop[] =>
  way.map(({ exit: _exit, ...stop }) => stop);
const lasts = (way: readonly OrderStop[]) => way.reduce((sum, { takesMs }) => sum + takesMs, 0n);

/** Whether a body with what it holds can take `exit` out of `from`, alone. */
function takesExit(
  policy: InstalledMap,
  state: WorldState,
  body: WorldEntity,
  held: readonly ObjectId[],
  from: string,
  exit: Exit,
): boolean {
  // Nobody is there to give a carrier a leg up or a steady hand.
  if (passageHeld(policy, state, from, exit.name)) return false;
  if (exitDenial(state, from, exit, held) || climbDenial(policy, body, exit)) return false;
  const ways = { from: from as SpaceId, to: exit.to as SpaceId };
  const kind = bodyOf(policy, bodyKind(body));
  return !policy.carrying || !wayDenial(policy, state, kind, held, exit, ways, () => false);
}

/**
 * The shortest way a body with what it holds can take; ties go to the exit the pack lists first.
 * An order goes no further than the place of the world it is given in. A walker finding their own
 * way back (`beyond`) may leave it when the room they seek lies outside.
 */
export function wayBetween(
  policy: InstalledMap,
  state: WorldState,
  body: WorldEntity,
  held: readonly ObjectId[],
  from: string,
  to: string,
  beyond = false,
): readonly Leg[] | undefined {
  const here = (room: { frame?: { frameId: string } | undefined; id: string } | undefined) =>
    !state.place ||
    state.spatialFrames.some((frame) => frame.frameId === (room?.frame?.frameId ?? room?.id));
  const outside = beyond && !here(policy.spaceDefinitions.find(({ id }) => id === to));
  const spaces = new Map(policy.spaces.map((space) => [space.id, space]));
  const open = new Map<string, { readonly at: bigint; readonly way: readonly Leg[] }>([
    [from, { at: 0n, way: [] }],
  ]);
  const done = new Set<string>();
  for (;;) {
    let next: string | undefined;
    for (const [id, { at }] of open)
      if (!done.has(id) && (next === undefined || at < open.get(next)!.at)) next = id;
    if (next === undefined) return undefined;
    const { at, way } = open.get(next)!;
    if (next === to) return way;
    done.add(next);
    if (way.length === MAX_ORDER_STOPS) continue;
    for (const exit of spaces.get(next)?.exits ?? []) {
      const into = spaces.get(exit.to);
      const [room, ...others] = policy.spaceDefinitions.filter(({ id }) => id === exit.to);
      if (!into || into.denyEntry !== undefined || !room || others.length) continue;
      const frameId = (room.frame?.frameId ?? room.id) as SpatialFrameId;
      if (!outside && !here(room)) continue;
      if (!takesExit(policy, state, body, held, next, exit)) continue;
      const takesMs =
        exit.way?.minutes === undefined ? LATER_MS : BigInt(exit.way.minutes) * 60_000n;
      const known = open.get(exit.to);
      if (known !== undefined && known.at <= at + takesMs) continue;
      const leg = {
        spaceId: exit.to as SpaceId,
        frameId,
        takesMs,
        exit,
      };
      open.set(exit.to, { at: at + takesMs, way: [...way, leg] });
    }
  }
}

/** Possessions with `held` in the hands of a character that acts as a persona of its own. */
const inOwnHands = (
  possessions: MobilityState["possessions"],
  held: readonly ObjectId[],
  personaId: WorldPersonaId,
): MobilityState["possessions"] => [
  ...possessions.filter(({ objectId }) => !held.includes(objectId)),
  ...held.map((objectId) => ({ objectId, holder: { kind: "persona", personaId } as const })),
];

/** A character doing in `spaceId` what `visitor` asked, by the rules of the visitor's own hands. */
const askedOf = (character: WorldEntity, visitor: Visitor, spaceId: SpaceId): Visitor => ({
  ...visitor,
  spaceId,
  personaId: character.objectId as string as WorldPersonaId,
  asked: { by: visitor.personaId, body: bodyKind(character) },
});

/** Whether a character could take `held` through every exit of `way`, as when it is asked to go. */
function takesAlong(
  policy: InstalledMap,
  current: MobilityState,
  visitor: Visitor,
  character: WorldEntity,
  held: readonly ObjectId[],
  way: readonly Leg[],
): boolean {
  const self = character.objectId as string as WorldPersonaId;
  const possessions = inOwnHands(current.possessions, held, self);
  let { state } = current;
  let spaceId = state.entities.find(({ objectId }) => objectId === character.objectId)!.spaceId;
  for (const stop of way) {
    const { ok } = decideVisitorMobility(
      policy,
      { state, possessions },
      askedOf(character, visitor, spaceId),
      {
        kind: "crossSpace",
        spaceId: stop.spaceId,
        frameId: stop.frameId,
        exit: stop.exit.name,
      },
    );
    const entities = ok && relocated(state, [character.objectId, ...held], stop);
    if (!entities) return false;
    state = { ...state, entities };
    ({ spaceId } = stop);
  }
  return true;
}

/**
 * The way a character would bring `objectId` home from `place`, if it lay there for them to take up:
 * undefined when the pack's rules, or the giver's, would not let them take it up or carry it back.
 * Whether whoever it belongs to lets them is asked when they get there (`orderStep`).
 */
function wayWith(
  { consent: _whose, ...policy }: InstalledMap,
  { state, possessions }: MobilityState,
  visitor: Visitor,
  character: WorldEntity,
  carried: readonly ObjectId[],
  objectId: ObjectId,
  place: OrderStop,
): readonly Leg[] | undefined {
  const thing = state.entities.find((entity) => entity.objectId === objectId);
  const wants = mannerOf(policy, character.objectId)?.wants;
  if (!thing || (wants && !namesThing(wants, thing))) return undefined;
  const { spaceId } = place;
  const there = relocated(state, [character.objectId, ...carried], place);
  if (!there) return undefined;
  const whole = withContents(state.entities, [objectId]);
  const { movement: _walk, ...still } = thing;
  const { containerId: _in, ...containment } = thing.containment ?? { kind: "object", capacity: 0 };
  const lying = there.map((entity) =>
    whole.has(entity.objectId)
      ? ({ ...(entity === thing ? { ...still, containment } : entity), spaceId } as WorldEntity)
      : entity,
  );
  const others = possessions.filter((held) => held.objectId !== objectId);
  const picked = decideVisitorMobility(
    policy,
    {
      state: { ...state, entities: lying },
      possessions: inOwnHands(others, carried, character.objectId as string as WorldPersonaId),
    },
    askedOf(character, visitor, spaceId),
    { kind: "pickup", objectId },
  );
  if (!picked.ok) return undefined;
  const held = [...carried, objectId];
  const way = wayBetween(policy, picked.state, character, held, spaceId, visitor.spaceId);
  return way && takesAlong(policy, picked, visitor, character, held, way) ? way : undefined;
}

/**
 * Whether a character sets out on an order. What it says is about itself, the way and the visitor's
 * words alone: nothing of how things are at the place, which nobody here knows. A thing the pack's
 * rules would never let them bring is only found out there (`barred`).
 */
export function decideOrder(
  policy: InstalledMap,
  current: MobilityState,
  visitor: Visitor,
  characterId: ObjectId,
  asked: AskedOrder,
  orderId: string,
) {
  const { state, possessions } = current;
  const { personaId, spaceId } = visitor;
  const now = state.simulationTime;
  const met = characterHere(policy, state, visitor, characterId);
  if (!met.ok) return met;
  const { character } = met;
  const who = personName(policy, characterId);
  const declined = (reason: string) => refuse("declined", reason);
  const manner = mannerOf(policy, characterId);
  if (!manner?.heeds?.includes("go")) return declined(`${who} goes nowhere when asked.`);
  if (asked.task.kind === "take" && !manner.heeds.includes("take"))
    return declined(`${who} will not fetch things when asked.`);
  const promised = promisedDenial(policy, state, characterId);
  if (promised) return declined(promised);
  const bearing = bearingDenial(policy, state, characterId);
  if (bearing) return declined(bearing);
  if (usableCondition(state, character)?.lead) return declined(`${who} is on a lead.`);
  if (staysInRoom(policy, character)) return declined(`${who} never leaves this room.`);
  const carried = heldByCharacter(possessions, characterId);
  if (onLead(state, spaceId, carried).length)
    return declined(`${who} is leading someone, and will not leave them.`);
  // Guests can name a built room they saw, even after a rename. Match
  // remembered names but check both legs against current entry rules.
  const commons = state.commons;
  const known = commons?.rooms.length
    ? policy.spaces.flatMap((room) => {
        if (
          !commons.rooms.some(({ spaceId }) => spaceId === room.id) ||
          ownersOf(commons, room.id).includes(personaId) ||
          (room.id === spaceId && visitorRoomSight(policy, spaceId, state, visitor.senses).visible)
        )
          return [room];
        const memory = visitor.senses?.places?.find(({ spaceId }) => spaceId === room.id);
        return memory ? [{ ...room, name: memory.name }] : [];
      })
    : policy.spaces;
  const places = visitorMatches(known, asked.place).filter(
    (place) =>
      place.id === spaceId ||
      (wayBetween(policy, state, character, carried, spaceId, place.id) &&
        wayBetween(policy, state, character, carried, place.id, spaceId)),
  );
  if (places.length > 1)
    return {
      ok: false as const,
      ...visitorQuestion(
        isSightless(policy) ? places.map(({ id }) => ({ id, name: "Somewhere" })) : places,
      ),
    };
  const [place] = places;
  if (place?.id === spaceId) return refuse("same-space", "That is here.");
  const out = place && wayBetween(policy, state, character, carried, spaceId, place.id);
  const light = place && out && wayBetween(policy, state, character, carried, place.id, spaceId);
  const inside = [...withContents(state.entities, [characterId, ...carried])].filter(
    (id) => id !== characterId && !carried.includes(id as ObjectId),
  ) as ObjectId[];
  if (!out || !light) return refuse("unknown-space", `${who} knows no way there and back.`);
  const laden = carried.length + inside.length > 0;
  if (laden && !takesAlong(policy, current, visitor, character, carried, [...out, ...light]))
    return declined(`${who} cannot take that way with what they carry.`);
  const busy = busyWith(character);
  const walked =
    character.movement?.status === "active"
      ? movementCompletionTime(character.movement.segment)
      : undefined;
  const free =
    busy === undefined ? now : walked !== undefined && walked > now ? walked : now + LATER_MS;
  // Whoever talks with someone else finishes that before it goes: at the latest when it would lapse.
  const start = openExchanges(state).reduce(
    (at, { actorId, personaId: other, until }) =>
      actorId === characterId && other !== personaId && until > at ? until : at,
    free as bigint,
  );
  const fits = (back: readonly OrderStop[]) =>
    start - now + lasts(out) + lasts(back) < ORDER_LIFE_MS;
  if (!fits(light)) return declined(`${who} will not go so far.`);
  if (!roomForOrder(state.orders ?? [], personaId, now))
    return refuse("too-many-orders", "Too many orders are still out. Wait for word of one.");

  const placeId = place!.id as SpaceId;
  const spaceOf = (id: string) => state.entities.find(({ objectId }) => objectId === id)?.spaceId;
  const { objectId: named, ...asks } = asked.task;
  const meant = meantBy(policy, visitor, named);
  // Of several of a name, the one that is there; nothing about it is said before word comes. Words
  // that mean nothing to the visitor stay words, though they be the id of something hidden from them.
  const there = meant.filter((id) => spaceOf(id) === placeId);
  if (there.length > 1) {
    const choices = meant.flatMap((id) => {
      const item = visitorItemById(policy, id);
      return item ? [{ id: visitorHandle(policy, item), name: item.name }] : [];
    });
    return { ok: false as const, ...visitorQuestion(choices) };
  }
  const objectId = there[0] ?? meant[0];
  const target: OrderTarget = objectId === undefined ? { named } : { objectId };
  const fetching = asks.kind === "take" && objectId !== undefined;
  // Laden, they may have to come back another way. One that is too long is as good as none.
  const bringing = fetching
    ? wayWith(policy, current, visitor, character, carried, objectId, out.at(-1)!)
    : undefined;
  const brings = bringing !== undefined && fits(bringing);
  const back = brings ? bringing : light;
  const holding = fetching
    ? ([...withContents(state.entities, [objectId])].filter((id) => id !== objectId) as ObjectId[])
    : [];
  const task: OrderTask = {
    ...asks,
    ...target,
    ...(fetching && !brings && { barred: true as const }),
    ...(brings && holding.length > 0 && { holding: holding.sort() }),
  };
  const runners =
    asked.word === "return"
      ? []
      : orderRunners(policy).filter((id) => {
          const body = state.entities.find((entity) => entity.objectId === id);
          return (
            id !== characterId &&
            body !== undefined &&
            isCharacter(body) &&
            !staysInRoom(policy, body) &&
            // They take the very way the character would, by every exit of it.
            back.every(({ exit }, at) =>
              takesExit(policy, state, body, [], back[at - 1]?.spaceId ?? placeId, exit),
            )
          );
        });
  const order: WorldOrder = {
    orderId,
    personaId,
    characterId,
    carrierId: characterId,
    task,
    word: asked.word,
    givenAt: now,
    out: stopsOf(out),
    back: stopsOf(back),
    runners: [
      ...runners.filter((id) => spaceOf(id) === placeId),
      ...runners.filter((id) => spaceOf(id) !== placeId),
    ].slice(0, MAX_ORDER_RUNNERS) as ObjectId[],
    stage: "out",
    reached: 0,
    nextAt: (start + out[0]!.takesMs) as SimTimeMs,
    carried,
    inside: inside.sort(),
  };
  const first = busy ?? (start > now ? "talking with someone" : undefined);
  const when = first === undefined ? "sets out" : `is ${first}, and will set out after that,`;
  const purpose = task.kind === "tell" ? " to whisper your message" : "";
  return {
    ok: true,
    order,
    says: `${who} ${when} for ${placeName({ ...policy, spaces: known }, placeId)}${purpose}.`,
  } as const;
}

const placeName = (policy: VisitorMap, id: string) => {
  if (isSightless(policy)) return "another place";
  const place = policy.spaces.find((space) => space.id === id);
  if (!place) return "a place that is gone";
  return place.proper ? place.name : `${place.article ?? "the"} ${place.name.toLowerCase()}`;
};

/**
 * What the thing or person of an order is called; words that named nothing are said as they were given.
 * To `asker`, who has not found it, a hidden one is only something.
 */
function calledIn(policy: VisitorMap, { objectId, named }: OrderTarget, asker?: Knower): string {
  if (objectId === undefined) return `“${named}”`;
  const item = visitorItemById(policy, objectId);
  return item && (!asker || knowsOf(asker, item)) ? thingName(policy, objectId) : "something";
}

/** The task as whoever carries it would say it; what is to be said to someone they keep back. */
function taskWords(policy: VisitorMap, order: WorldOrder, asker?: Knower): string {
  const what = calledIn(policy, order.task, asker);
  const at = placeName(policy, orderPlace(order));
  switch (order.task.kind) {
    case "find":
      return `see whether ${what} is in ${at}`;
    case "take":
      return `fetch ${what} from ${at}`;
    case "tell":
      return asker ? `say something to ${what} in ${at}` : `whisper a message to ${what} in ${at}`;
  }
}

/** Whether word of an order comes from someone who was only told whether it was done. */
const secondHand = ({ word, carrierId, characterId }: WorldOrder) =>
  word === "runner" && carrierId !== characterId;

/** Word of an order, as it reaches who gave it: a runner knows only whether it was done. */
export function orderReport(policy: VisitorMap, order: WorldOrder): string {
  const { result } = order.outcome!;
  const who = personName(policy, order.characterId);
  if (secondHand(order)) {
    const runner = personName(policy, order.carrierId);
    // The giver knows what was asked. The runner supplies only the outcome.
    const confirmation = order.task.kind === "tell" ? " Your message was whispered." : "";
    return result === "done"
      ? `${runner} brings word that ${thingName(policy, order.characterId)} did as you asked.${confirmation}`
      : `${runner} brings word that ${thingName(policy, order.characterId)} did not do as you asked, and does not know why.`;
  }
  const what = calledIn(policy, order.task);
  const at = placeName(policy, orderPlace(order));
  const says = order.word === "letter" ? "writes" : "says";
  const told = (): string => {
    switch (result) {
      case "done":
        if (order.task.kind === "find") return `${what} is in ${at}`;
        return order.task.kind === "take"
          ? `they brought ${what} from ${at}`
          : `they whispered to ${what} in ${at}`;
      case "missing":
        return `${what} was not to be found in ${at}`;
      case "too-dark":
        return `it was too dark to see in ${at}`;
      case "refused":
        return `${what} could not be brought from ${at}`;
      case "hands-full":
        return `they could hold nothing more when they found ${what} in ${at}`;
    }
  };
  return `${who} ${says}: ${told()}.`;
}

/** Whether word of an order can be had in `spaceId`: a letter lies there, or its carrier is there. */
export const wordWaits = (state: WorldState, order: WorldOrder, spaceId: string): boolean =>
  order.stage === "home" &&
  (order.word === "letter"
    ? orderHome(order) === spaceId
    : state.entities.some(
        (entity) =>
          entity.objectId === order.carrierId && entity.spaceId === spaceId && isCharacter(entity),
      ));

/** What a carrier answers whoever stops them, and the word they had for that visitor, if any. */
export function decideQuestion(
  policy: VisitorMap,
  state: WorldState,
  visitor: Visitor,
  characterId: ObjectId,
) {
  const met = characterHere(policy, state, visitor, characterId);
  if (!met.ok) return met;
  const who = personName(policy, characterId);
  const mine = state.orders?.find(
    (order) =>
      order.personaId === visitor.personaId &&
      order.carrierId === characterId &&
      (order.stage === "back" || wordWaits(state, order, visitor.spaceId)),
  );
  if (mine)
    return { ok: true, order: mine, reported: true, says: orderReport(policy, mine) } as const;
  const order = orderCarriedBy(state, characterId);
  if (!order) return refuse("declined", `${who} is on no errand.`);
  const from = placeName(policy, orderHome(order));
  const own = order.personaId === visitor.personaId;
  const errand = `to ${taskWords(policy, order, own ? undefined : visitor)}`;
  const sent = own ? "you sent them" : `they were sent from ${from}`;
  const says = ((): string => {
    if (order.stage === "out") return `${who} says ${sent} ${errand}.`;
    if (order.word === "letter")
      return `${who} carries a letter to ${from}, and does not know what it says.`;
    const done = order.outcome!.result === "done" ? "was done" : "was not done";
    return secondHand(order)
      ? `${who} runs to ${from} with word that what was asked ${done}.`
      : `${who} says ${sent} ${errand}, and that it ${done}.`;
  })();
  return { ok: true, order, reported: false, says } as const;
}

/** Whether a visitor can keep a carrier with them, which lasts while they stay in the same room. */
export function decideDetention(
  policy: VisitorMap,
  state: WorldState,
  visitor: Visitor,
  characterId: ObjectId,
) {
  const met = characterHere(policy, state, visitor, characterId);
  if (!met.ok) return met;
  const who = personName(policy, characterId);
  const order = orderCarriedBy(state, characterId);
  if (!order) return refuse("declined", `${who} is on no errand.`);
  return { ok: true, order, says: `${who} stays while you keep them here.` } as const;
}

/** An order as the player who gave it knows of it: what they asked, and the word that reached them. */
export interface KnownOrder {
  readonly orderId: string;
  readonly characterId: string;
  readonly asked: string;
  readonly givenAt: string;
  /** Null for every silence alike: nothing tells one still under way from one that is lost. */
  readonly word: { readonly says: string; readonly heardAt: string } | null;
  /** Word is to be had where the player stands. */
  readonly waiting?: true;
}

/** A player's own account of the orders they gave, the oldest first. */
export const knownOrders = (
  policy: VisitorMap,
  state: WorldState,
  personaId: string,
  spaceId: string,
): readonly KnownOrder[] =>
  (state.orders ?? [])
    .filter((order) => order.personaId === personaId)
    .sort((a, b) => (a.givenAt < b.givenAt ? -1 : a.givenAt > b.givenAt ? 1 : 0))
    .map((order) => ({
      orderId: order.orderId,
      characterId: order.characterId,
      asked: `${personName(policy, order.characterId)} is to ${taskWords(policy, order)}.`,
      givenAt: order.givenAt.toString(),
      word:
        order.stage === "told"
          ? { says: orderReport(policy, order), heardAt: order.ended!.at.toString() }
          : null,
      ...(wordWaits(state, order, spaceId) && { waiting: true as const }),
    }));

declare module "../family.js" {
  interface VisitorFamilies {
    ordering: true;
  }
}

export const orderingFamily: VisitorFamily<"ordering"> = {
  id: "ordering",
  timeless: ["order", "question", "detain", "hear"],
  lengths: { order: 0, question: 0, detain: 0, hear: 0 },
};
