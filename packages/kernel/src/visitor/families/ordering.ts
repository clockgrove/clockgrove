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
  type OrderTask,
  type OrderWord,
  openExchanges,
  orderCarriedBy,
  orderHome,
  orderPlace,
  relocated,
  roomForOrder,
  type WorldEntity,
  type WorldOrder,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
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
import type { VisitorFamily } from "../family.js";
import { seenHidden } from "../knowledge.js";
import { bodyKind, bodyOf, carriedLoad, thingName, wayDenial } from "../loads.js";
import type { VisitorMap } from "../map.js";
import { decideVisitorMobility } from "../mobility.js";
import type { InstalledMap, MobilityState, Visitor } from "../possessions.js";
import { visitorHandle, visitorItemById } from "../things.js";

/** An order as a visitor gives it: where to, what to do there, and how word is to come back. */
export interface AskedOrder {
  /** The place by its id or its name. */
  readonly place: string;
  readonly task: OrderTask;
  readonly word: OrderWord;
}

const refuse = <C extends string>(code: C, reason: string) =>
  ({ ok: false, code, reason }) as const;

/** The space a visitor's word for a place means: its id, or the first of that name. */
const orderedPlace = ({ spaces }: VisitorMap, place: string) =>
  spaces.find(({ id }) => id === place) ??
  spaces.find(({ name }) => name.toLowerCase() === place.toLowerCase());

/** Everything a word for a far thing or person could mean, in pack order. */
const calledSo = (policy: VisitorMap, named: string) =>
  policy.entities.filter(
    (item) =>
      item.id === named ||
      visitorHandle(policy, item) === named ||
      item.name.toLowerCase() === named.toLowerCase(),
  );

/**
 * What a visitor's word for a far thing or person may mean. One hidden from them, which they have not
 * found, is not among them: a character is no way to try out its name.
 */
const meantBy = (
  policy: VisitorMap,
  { personaId, senses }: Pick<Visitor, "personaId" | "senses">,
  named: string,
): readonly string[] =>
  calledSo(policy, named)
    .filter(
      (item) =>
        (!item.discoverBy && !item.group) ||
        seenHidden(senses && { personaId, senses }, item.id, false),
    )
    .map(({ id }) => id);

/** What deciding an order for `named` may read, wherever it is. */
export const orderNames = (policy: VisitorMap, named: string): readonly string[] => [
  ...calledSo(policy, named).map(({ id }) => id),
  ...orderRunners(policy),
];

/** Those the pack lets run with word: whoever heeds being asked to go. */
const orderRunners = ({ entities }: VisitorMap): readonly string[] =>
  entities.flatMap(({ id, manner }) => (manner?.heeds?.includes("go") ? [id] : []));

/** The shortest way a body with what it holds can take; ties go to the exit the pack lists first. */
function wayBetween(
  policy: InstalledMap,
  state: WorldState,
  body: WorldEntity,
  held: readonly ObjectId[],
  from: string,
  to: string,
): readonly OrderStop[] | undefined {
  const spaces = new Map(policy.spaces.map((space) => [space.id, space]));
  const kind = bodyOf(policy, bodyKind(body));
  const open = new Map<string, { readonly at: bigint; readonly way: readonly OrderStop[] }>([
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
      // Nobody is there to give a carrier a leg up or a steady hand.
      if (exit.way?.high || exit.way?.steady || climbDenial(policy, body, exit)) continue;
      const ways = { from: next as SpaceId, to: exit.to as SpaceId };
      if (policy.carrying && wayDenial(policy, state, kind, held, exit, ways, () => false))
        continue;
      const takesMs =
        exit.way?.minutes === undefined ? LATER_MS : BigInt(exit.way.minutes) * 60_000n;
      const known = open.get(exit.to);
      if (known !== undefined && known.at <= at + takesMs) continue;
      const stop = {
        spaceId: exit.to as SpaceId,
        frameId: (room.frame?.frameId ?? room.id) as SpatialFrameId,
        takesMs,
      };
      open.set(exit.to, { at: at + takesMs, way: [...way, stop] });
    }
  }
}

/** Whether `self` could take `held` along the whole of `way`, by the rules of a visitor's own hands. */
function takesAlong(
  policy: InstalledMap,
  current: MobilityState,
  visitor: Visitor,
  character: WorldEntity,
  held: readonly ObjectId[],
  way: readonly OrderStop[],
): boolean {
  const self = character.objectId as string as WorldPersonaId;
  const possessions = [
    ...current.possessions.filter(({ objectId }) => !held.includes(objectId)),
    ...held.map((objectId) => ({
      objectId,
      holder: { kind: "persona", personaId: self } as const,
    })),
  ];
  let { state } = current;
  let spaceId = state.entities.find(({ objectId }) => objectId === character.objectId)!.spaceId;
  for (const stop of way) {
    const { ok } = decideVisitorMobility(
      policy,
      { state, possessions },
      {
        ...visitor,
        spaceId,
        personaId: self,
        asked: { by: visitor.personaId, body: bodyKind(character) },
      },
      { kind: "crossSpace", spaceId: stop.spaceId, frameId: stop.frameId },
    );
    const entities = ok && relocated(state, [character.objectId, ...held], stop);
    if (!entities) return false;
    state = { ...state, entities };
    ({ spaceId } = stop);
  }
  return true;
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
  if (character.useCondition?.lead) return declined(`${who} is on a lead.`);
  if (staysInRoom(policy, character)) return declined(`${who} never leaves this room.`);
  const carried = heldByCharacter(possessions, characterId);
  if (onLead(state, spaceId, carried).length)
    return declined(`${who} is leading someone, and will not leave them.`);
  // A place nobody can get to is no more known than one there is not.
  const place = orderedPlace(policy, asked.place);
  if (place?.id === spaceId) return refuse("same-space", "That is here.");
  const out = place && wayBetween(policy, state, character, carried, spaceId, place.id);
  const back = place && out && wayBetween(policy, state, character, carried, place.id, spaceId);
  const inside = [...withContents(state.entities, [characterId, ...carried])].filter(
    (id) => id !== characterId && !carried.includes(id as ObjectId),
  ) as ObjectId[];
  if (!out || !back) return refuse("unknown-space", `${who} knows no way there and back.`);
  const laden = carried.length + inside.length > 0;
  if (laden && !takesAlong(policy, current, visitor, character, carried, [...out, ...back]))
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
  const total = [...out, ...back].reduce((sum, { takesMs }) => sum + takesMs, start - now);
  if (total >= ORDER_LIFE_MS) return declined(`${who} will not go so far.`);
  if (!roomForOrder(state.orders ?? [], personaId, now))
    return refuse("too-many-orders", "Too many orders are still out. Wait for word of one.");

  const placeId = place!.id as SpaceId;
  const spaceOf = (id: string) => state.entities.find(({ objectId }) => objectId === id)?.spaceId;
  const meant = meantBy(policy, visitor, asked.task.objectId);
  // Of several of a name, the one that is there; nothing about it is said before word comes.
  const objectId = meant.find((id) => spaceOf(id) === placeId) ?? meant[0] ?? asked.task.objectId;
  const barred = () => {
    const thing = state.entities.find((entity) => entity.objectId === objectId);
    // One there is no such thing as is simply missing when they get there.
    if (!thing) return false;
    if (manner.wants && !namesThing(manner.wants, thing)) return true;
    const { containerId: _in, ...containment } = thing.containment ?? {
      kind: "object",
      capacity: 0,
    };
    const there = relocated(state, [characterId, ...carried], out.at(-1)!);
    if (!there) return true;
    const { movement: _walk, ...still } = thing;
    const at = {
      ...state,
      entities: there.map((entity) =>
        entity.objectId === objectId
          ? ({ ...still, containment, spaceId: placeId } as WorldEntity)
          : entity,
      ),
    };
    const held = [...carried, objectId as ObjectId];
    return (
      (policy.carrying === true &&
        carriedLoad(policy, at, bodyOf(policy, bodyKind(character)), held).band === "too-much") ||
      !takesAlong(policy, { state: at, possessions }, visitor, character, held, back)
    );
  };
  const task: OrderTask =
    asked.task.kind === "take"
      ? { kind: "take", objectId, ...(barred() && { barred: true }) }
      : { ...asked.task, objectId };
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
            wayBetween(policy, state, body, [], placeId, spaceId)?.length === back.length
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
    out,
    back,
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
  return { ok: true, order, says: `${who} ${when} for ${placeName(policy, placeId)}.` } as const;
}

const placeName = ({ spaces }: VisitorMap, id: string) => {
  const place = spaces.find((space) => space.id === id);
  if (!place) return "a place that is gone";
  return place.proper ? place.name : `${place.article ?? "the"} ${place.name.toLowerCase()}`;
};

/** What a thing or person of an order is called; a word that names nothing is said as it was given. */
const calledIn = (policy: VisitorMap, id: string) =>
  visitorItemById(policy, id) ? thingName(policy, id) : `“${id}”`;

/** The task as whoever carries it would say it; what is to be said to someone they keep back. */
function taskWords(policy: VisitorMap, order: WorldOrder): string {
  const what = calledIn(policy, order.task.objectId);
  const at = placeName(policy, orderPlace(order));
  switch (order.task.kind) {
    case "find":
      return `see whether ${what} is in ${at}`;
    case "take":
      return `fetch ${what} from ${at}`;
    case "tell":
      return `say something to ${what} in ${at}`;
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
    return result === "done"
      ? `${runner} brings word that ${thingName(policy, order.characterId)} did as you asked.`
      : `${runner} brings word that ${thingName(policy, order.characterId)} did not do as you asked, and does not know why.`;
  }
  const what = calledIn(policy, order.task.objectId);
  const at = placeName(policy, orderPlace(order));
  const says = order.word === "letter" ? "writes" : "says";
  const told = (): string => {
    switch (result) {
      case "done":
        if (order.task.kind === "find") return `${what} is in ${at}`;
        return order.task.kind === "take"
          ? `they brought ${what} from ${at}`
          : `${what} was told in ${at}`;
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
  const errand = `to ${taskWords(policy, order)}`;
  const sent =
    order.personaId === visitor.personaId ? "you sent them" : `they were sent from ${from}`;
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

export const orderingFamily: VisitorFamily<"ordering"> = { id: "ordering" };
