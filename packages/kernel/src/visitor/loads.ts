import { playerMap, playerProfile } from "./player-profile.js";
// package-export: *

import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import { sentenceName } from "@clockgrove/contracts";
import {
  amountKind,
  borneBy,
  canBeAmount,
  findEntity,
  type Holder,
  handsOnWays,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { isAsh, residueMass } from "./ash.js";

import type { VisitorMap } from "./map.js";
import { supportedExit } from "./spans.js";
import { visitorItemById } from "./things.js";

/** How laden a body is: it carries easily, it is heavily laden, or it would carry too much. */
export type LoadBand = "easy" | "heavy" | "too-much";

/** A plain fact as the pack records it; only facts with a value are read. */
export interface CarryingFact {
  readonly subject: string;
  readonly fact: string;
  readonly value?: unknown;
  /** Hidden from a look. A lift may reveal it by touch. */
  readonly secret?: true;
}

/** Element descriptions can imply the material or contents of an object. */
export function secretElementsOf(facts?: readonly CarryingFact[]) {
  return new Set(
    facts?.flatMap(({ subject, fact, secret }) =>
      secret && ["material", "capacity", "amount", "holds", "heat", "wetness"].includes(fact)
        ? [subject]
        : [],
    ),
  );
}

/** A visitor map whose world may opt into carrying, with the pack's plain facts. */
export type CarryingMap = VisitorMap & { readonly facts?: readonly CarryingFact[] };

type Strength = "weak" | "ordinary" | "strong";

/** The hands and strength of a kind of body: a player profile or character archetype. */
export interface Body {
  readonly hands: number;
  readonly strength: Strength;
}

/** What being laden does that the rules read. */
export interface LadenEffects {
  readonly noise: "quiet" | "loud";
  readonly climb: boolean;
  readonly squeeze: boolean;
}

export interface CarriedThing {
  readonly objectId: ObjectId;
  /** Its own mass and everything inside it, in grams; a thing without a mass fact weighs nothing. */
  readonly mass: number;
  readonly size?: string;
  readonly rolled: boolean;
  /** Borne with others: this body takes its share of the mass and the grip (`peopleToLift`). */
  readonly shared?: true;
}

export interface Load {
  readonly band: LoadBand;
  /** Grams the body feels: a rolled thing counts a quarter of its mass. */
  readonly felt: number;
  /** Grams really carried, contents included, as a way bears them. */
  readonly mass: number;
  /** Grip units held; each hand grips `UNITS_PER_HAND`. */
  readonly units: number;
  readonly body: Body;
  readonly things: readonly CarriedThing[];
  readonly effects: LadenEffects;
}

export interface CarryingRefusal {
  readonly code:
    | "too-much"
    | "does-not-fit"
    | "too-laden"
    | "too-wide"
    | "no-footing"
    | "too-heavy-for-way"
    | "out-of-reach"
    | "unsteady";
  readonly reason: string;
}

/** The subject for the acting visitor on a scoped map. A character's kind is its archetype id. */
export const VISITOR_BODY_KIND = "visitor";

/**
 * Decision: the easy and heavy edges in grams by strength. Ordinary follows the felt mass bands
 * of plain facts (5 kg feels weighty, 25 kg heavy); weak halves them roughly and strong doubles them.
 */
export const STRENGTH_GRAMS: Readonly<Record<Strength, readonly [number, number]>> = {
  weak: [5000, 12000],
  ordinary: [10000, 25000],
  strong: [20000, 50000],
};

/** Decision: a hand grips two hand-sized things or four palm-sized ones; an armful takes both. */
export const UNITS_PER_HAND = 4;

/** `body` with `steadying` of its hands kept on ways it steadies, which carry nothing else. */
export function freeHands(body: Body, steadying = 0): Body {
  return steadying ? { ...body, hands: Math.max(0, body.hands - steadying) } : body;
}

/** What someone bears with others, which their hands and strength count beside what they hold. */
export function sharedBy(state: WorldState, person: Holder): readonly ObjectId[] {
  const lift = borneBy(state, person);
  return lift === undefined ? [] : [lift.objectId];
}

/** Pickup and changes of inventory use the same committed hands and share of a lift. */
export function carryingFor(
  policy: CarryingMap,
  state: WorldState,
  person: Holder,
  kind = VISITOR_BODY_KIND,
  reserved = handsOnWays(state, person),
  shared = sharedBy(state, person),
) {
  const body = freeHands(
    bodyOf(person.kind === "persona" ? playerMap(policy, state, person) : policy, kind),
    reserved,
  );
  return {
    body,
    shared,
    checked: Boolean(policy.carrying || (state.waySupport && reserved)),
    load: (held: readonly ObjectId[], after = state) =>
      carriedLoad(policy, after, body, held, shared),
  };
}

const SIZE_UNITS: Readonly<Record<string, number>> = {
  palm: 1,
  hand: 2,
  armful: 8,
  "two-person": 16,
  // A thing fixed in place cannot be gripped by any number of hands.
  fixed: Number.POSITIVE_INFINITY,
};
const SIZE_RANK = ["palm", "hand", "armful", "two-person", "fixed"];
const DEFAULT_UNITS = 2;
const ROLLED_UNITS = 8;

export const LOAD_WORDS: Readonly<Record<LoadBand, string>> = {
  easy: "You carry what you have easily.",
  heavy:
    "You are heavily laden: you move noisily, cannot climb and cannot squeeze through a tight way.",
  "too-much": "You carry more than you can.",
};

export function ladenEffects(band: LoadBand): LadenEffects {
  const laden = band !== "easy";
  return { noise: laden ? "loud" : "quiet", climb: !laden, squeeze: !laden };
}

/** The first value of each fact by subject, built once per list of facts. */
const factIndexes = new WeakMap<
  readonly CarryingFact[],
  ReadonlyMap<string, ReadonlyMap<string, CarryingFact>>
>();

/** The pack's own record of a fact, which says whether it may be told. */
export function visitorFactRecord(
  policy: Pick<CarryingMap, "facts">,
  subject: string,
  fact: string,
): CarryingFact | undefined {
  if (policy.facts === undefined) return undefined;
  let index = factIndexes.get(policy.facts);
  if (index === undefined) {
    const built = new Map<string, Map<string, CarryingFact>>();
    for (const record of policy.facts) {
      const known = built.get(record.subject) ?? new Map<string, CarryingFact>();
      built.set(record.subject, known);
      if (!known.has(record.fact)) known.set(record.fact, record);
    }
    index = built;
    factIndexes.set(policy.facts, index);
  }
  return index.get(subject)?.get(fact);
}

/** What the pack plainly says of a thing or a kind of body, when it says it. */
export function visitorFact(policy: Pick<CarryingMap, "facts">, subject: string, fact: string) {
  return visitorFactRecord(policy, subject, fact)?.value;
}

/** Authored capabilities belong to the original thing, never its residue. */
export function usableFact(
  state: WorldState,
  policy: Pick<CarryingMap, "facts">,
  subject: string,
  fact: string,
) {
  return isAsh(state, subject) ? undefined : visitorFact(policy, subject, fact);
}

/** Builds the index of a pack's facts; `indexVisitorMap` calls it. */
export function indexVisitorFacts(policy: CarryingMap): void {
  visitorFact(policy, "", "");
}

/** The body of a kind: two hands and ordinary strength unless its facts say otherwise. */
export function bodyOf(policy: CarryingMap, kind: string): Body {
  const hands = visitorFact(policy, kind, "hands");
  const strength = visitorFact(policy, kind, "strength");
  return {
    hands: typeof hands === "number" ? hands : 2,
    strength: strength === "weak" || strength === "strong" ? strength : "ordinary",
  };
}

/** A character's body kind: its archetype id without the version. */
export function bodyKind(entity: WorldEntity) {
  return entity.archetypeId.split("@")[0]!;
}

function mass(policy: CarryingMap, id: string) {
  const value = visitorFact(policy, id, "mass");
  return typeof value === "number" ? value : 0;
}

function sizeOf(policy: CarryingMap, id: string) {
  const value = visitorFact(policy, id, "size");
  return typeof value === "string" ? value : undefined;
}

function contents(state: WorldState, id: string): string[] {
  const inside = state.entities
    .filter((entity) => entity.containment?.containerId === id)
    .map((entity) => entity.objectId as string);
  return inside.flatMap((child) => [child, ...contents(state, child)]);
}

/**
 * Whether a thing is the units it counts, as ten cups are, and not a holder of them, as a purse of
 * coins is: an act made it, or its kind is declared and the pack gives it no mass of its own.
 */
export function isAmount(policy: CarryingMap, thing: WorldEntity): boolean {
  const { made, objectId, resource } = thing;
  if (!canBeAmount(thing)) return false;
  return (
    made === true ||
    (amountKind(policy, resource?.kind) !== undefined &&
      visitorFact(policy, objectId, "mass") === undefined)
  );
}

/** What the units of an amount weigh: each unit's grams, or what a mend made the one of them. */
export function amountMass(policy: CarryingMap, thing: WorldEntity): number {
  const { damage, resource } = thing;
  if (damage?.mass !== undefined && isAmount(policy, thing)) return damage.mass;
  return (amountKind(policy, resource?.kind)?.mass ?? 0) * (resource?.quantity ?? 0);
}

function unitsMass(policy: CarryingMap, state: WorldState, id: string) {
  if (policy.amounts === undefined) return 0;
  const thing = state.entities.find((entity) => entity.objectId === id);
  return thing ? amountMass(policy, thing) : 0;
}

function currentMass(policy: CarryingMap, state: WorldState, id: string) {
  if (!isAsh(state, id)) return mass(policy, id) + unitsMass(policy, state, id);
  const fuel = findEntity(state.entities, id);
  return residueMass(fuel, visitorFact(policy, id, "mass"));
}

/** A thing's own mass, its units' and its contents', in grams. */
export function thingMass(policy: CarryingMap, state: WorldState, id: string) {
  return [id, ...contents(state, id)].reduce(
    (total, each) => total + currentMass(policy, state, each),
    0,
  );
}

/** How many people it takes to lift a thing together: its `people` fact, and two without one. */
export function peopleToLift(policy: CarryingMap, id: string): number {
  const people = visitorFact(policy, id, "people");
  return typeof people === "number" ? people : 2;
}

/**
 * What a thing weighs in the hand now, with its units and contents. Undefined when the pack gives
 * no mass for it. Only lifting reveals its secret mass. Hidden contents never contribute.
 */
export function feltMass(
  policy: CarryingMap,
  state: WorldState,
  id: string,
  lifting = false,
): number | undefined {
  const secret = (each: string) =>
    (!lifting || each !== id) && visitorFactRecord(policy, each, "mass")?.secret === true;
  const known =
    (isAsh(state, id) && currentMass(policy, state, id) > 0) ||
    visitorFact(policy, id, "mass") !== undefined ||
    unitsMass(policy, state, id) > 0;
  if (!known || secret(id)) return undefined;
  return [id, ...contents(state, id)]
    .filter((each) => !secret(each))
    .reduce((total, each) => total + currentMass(policy, state, each), 0);
}

/**
 * The load of a body holding `held` (inventory roots) in this state. A thing in `shared` is borne
 * with others ([together](../../docs/together.md)): it counts here even when another holds it, at one
 * body's share of its mass and its grip, rounded up.
 */
export function carriedLoad(
  policy: CarryingMap,
  state: WorldState,
  body: Body,
  held: readonly ObjectId[],
  shared: readonly ObjectId[] = [],
): Load {
  const ids = [...held, ...shared.filter((id) => !held.includes(id))];
  const things = ids.map((objectId) => {
    const ash = isAsh(state, objectId);
    const size = ash ? undefined : sizeOf(policy, objectId);
    const people = shared.includes(objectId) ? peopleToLift(policy, objectId) : 1;
    const isShared = shared.includes(objectId);
    const whole = thingMass(policy, state, objectId);
    return {
      objectId,
      mass: Math.ceil(whole / people),
      ...(size !== undefined && { size }),
      rolled: !ash && visitorFact(policy, objectId, "moves") === "rolled",
      ...(isShared && { shared: true as const }),
    };
  });
  let felt = 0;
  let units = 0;
  for (const thing of things) {
    // A carrier bears its own weight. Its operator needs free hands only to travel.
    if (!isAsh(state, thing.objectId) && visitorFact(policy, thing.objectId, "propulsion"))
      continue;
    felt += thing.rolled ? Math.ceil(thing.mass / 4) : thing.mass;
    const grip = thing.rolled ? ROLLED_UNITS : (SIZE_UNITS[thing.size ?? ""] ?? DEFAULT_UNITS);
    units += thing.shared ? Math.ceil(grip / peopleToLift(policy, thing.objectId)) : grip;
  }
  const [easy, heavy] = STRENGTH_GRAMS[body.strength];
  const band: LoadBand =
    units > body.hands * UNITS_PER_HAND || felt > heavy
      ? "too-much"
      : felt > easy
        ? "heavy"
        : "easy";
  return {
    band,
    felt,
    mass: things.reduce((total, thing) => total + thing.mass, 0),
    units,
    body,
    things,
    effects: ladenEffects(band),
  };
}

/** Whether a way bearing `way.bears` grams takes `carried` grams. The cave game's weight guard reads it too. */
export function wayBears(way: { readonly bears?: number }, carried: number) {
  return way.bears === undefined || carried <= way.bears;
}

/** The pack's name for a thing, as a sentence reads it. */
export function thingName(policy: VisitorMap, id: string, initial = false) {
  const entity = visitorItemById(policy, id);
  return entity ? sentenceName(entity, initial) : initial ? "It" : "it";
}

export const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Whether `thing` fits in `container`: by size, and by mass against the `bears` fact of the
 * container and of every container around it.
 */
export function fitDenial(
  policy: CarryingMap,
  state: WorldState,
  thing: ObjectId,
  container: ObjectId,
): string | undefined {
  const outer = sizeOf(policy, container);
  const ash = isAsh(state, thing);
  const inner = ash ? undefined : sizeOf(policy, thing);
  const what = thingName(policy, thing);
  if (!ash && visitorFact(policy, thing, "propulsion"))
    return `${what} travels under its own power or with its crew.`;
  if (inner === "fixed") return `${thingName(policy, thing, true)} is fixed in place.`;
  if (outer !== undefined && SIZE_RANK.indexOf(inner ?? "hand") >= SIZE_RANK.indexOf(outer))
    return `${thingName(policy, thing, true)} is too big to go in ${thingName(policy, container)}.`;
  const added = thingMass(policy, state, thing);
  const parents = new Map(
    state.entities.map((entity) => [entity.objectId as string, entity.containment?.containerId]),
  );
  const seen = new Set<string>();
  for (let at: string | undefined = container; at && !seen.has(at); at = parents.get(at)) {
    seen.add(at);
    const bears = visitorFact(policy, at, "bears");
    if (typeof bears !== "number" || contents(state, at).includes(thing)) continue;
    if (thingMass(policy, state, at) - mass(policy, at) + added > bears)
      return `${thingName(policy, at, true)} would not hold the weight of ${what} as well.`;
  }
  return;
}

/** Why the load would be too much, in felt words. */
export function tooMuchWhy(load: Load, alone: Load) {
  if (alone.things.some((thing) => thing.size === "fixed")) return "it is fixed in place";
  if (alone.band === "too-much")
    return alone.units > load.body.hands * UNITS_PER_HAND
      ? "it needs more hands than you have"
      : "it is too heavy for you";
  return load.units > load.body.hands * UNITS_PER_HAND
    ? "your hands are full"
    : "it is too heavy with what you already carry";
}

type Exit = VisitorMap["spaces"][number]["exits"][number];

/** Ground a rolled thing will not cross: a space whose footing is soft or rough. */
function looseGround(policy: CarryingMap, space: string) {
  const footing = visitorFact(policy, space, "footing");
  return footing === "soft" || footing === "rough" ? footing : undefined;
}

/** Why a load cannot pass through `exit` from `from` into `to`, or undefined when it can. */
function wayProblem(
  policy: CarryingMap,
  load: Load,
  exit: Exit,
  from: SpaceId,
  to: SpaceId,
  bearing = load.mass,
): CarryingRefusal | undefined {
  const way = exit.way ?? {};
  const here = looseGround(policy, from);
  const there = looseGround(policy, to);
  for (const thing of load.things) {
    if (!thing.rolled) continue;
    const name = thingName(policy, thing.objectId, true);
    if (way.width !== "wide")
      return { code: "too-wide", reason: `${name} needs a wide way, and ${exit.name} is not.` };
    if (here)
      return { code: "no-footing", reason: `${name} will not roll on the ${here} ground here.` };
    if (there)
      return {
        code: "no-footing",
        reason: `${name} will not roll on the ${there} ground beyond ${exit.name}.`,
      };
  }
  if (way.climb && !load.effects.climb)
    return { code: "too-laden", reason: `You are too heavily laden to climb ${exit.name}.` };
  if (way.width === "tight") {
    if (!load.effects.squeeze)
      return {
        code: "too-laden",
        reason: `You are too heavily laden to squeeze through ${exit.name}.`,
      };
    const bulky = load.things.find(
      (thing) => SIZE_RANK.indexOf(thing.size ?? "hand") >= SIZE_RANK.indexOf("armful"),
    );
    if (bulky)
      return {
        code: "too-wide",
        reason: `${thingName(policy, bulky.objectId, true)} will not fit through ${exit.name}.`,
      };
  }
  if (!wayBears(way, bearing))
    return {
      code: "too-heavy-for-way",
      reason: `${capital(exit.name)} would not bear all you carry.`,
    };
  return;
}

/**
 * Why the visitor cannot take `exit` from `from` into `to` with what they hold, with one thing
 * that would work: putting down a named thing `canDrop` allows, everything, or staying. Undefined
 * when the way allows the load. The way bears all that crosses it at once: a thing in `shared`
 * whole, though the body takes half, and `alongside`, what another carries through with them.
 */
export function wayDenial(
  policy: CarryingMap,
  state: WorldState,
  body: Body,
  held: readonly ObjectId[],
  exit: Exit,
  ways: { readonly from: SpaceId; readonly to: SpaceId },
  canDrop: (id: ObjectId) => boolean,
  shared: readonly ObjectId[] = [],
  alongside: readonly ObjectId[] = [],
): CarryingRefusal | undefined {
  exit = supportedExit(policy, state, ways.from, exit);
  const whole = (ids: readonly ObjectId[]) =>
    [...new Set(ids)].reduce((total, id) => total + thingMass(policy, state, id), 0);
  const problem = (load: readonly ObjectId[]) =>
    wayProblem(
      policy,
      carriedLoad(policy, state, body, load, shared),
      exit,
      ways.from,
      ways.to,
      whole([...load, ...shared, ...alongside]),
    );
  const found = problem(held);
  if (!found) return;
  const lighter = held.find(
    (id) => !shared.includes(id) && canDrop(id) && !problem(held.filter((other) => other !== id)),
  );
  const instead = lighter
    ? `You could put down ${thingName(policy, lighter)} first.`
    : shared.length
      ? "You could let go of what you carry together first."
      : held.every(canDrop)
        ? "You could put down what you carry first."
        : "You could stay where you are.";
  return { code: found.code, reason: `${found.reason} ${instead}` };
}

/** A private account of one's own abilities. Hidden traits stay out of the projection. */
export function playerAbilities(
  policy: CarryingMap,
  state: WorldState,
  by: { readonly personaId: string },
) {
  const profile = playerProfile(policy, state, by);
  const body = playerMap(policy, state, by);
  const { hands, strength } = bodyOf(body, VISITOR_BODY_KIND);
  const tiredness = profile?.tiredness ?? policy.tiredness;
  const traits: Record<string, unknown> = {};
  for (const [fact, fallback] of Object.entries({
    hands,
    strength,
    reach: "ordinary",
    senses: ["sight", "touch", "smell", "hearing", "taste"],
    mends: [],
  })) {
    const record = visitorFactRecord(body, VISITOR_BODY_KIND, fact);
    if (!record?.secret) traits[fact] = record?.value ?? fallback;
  }
  return {
    body: profile?.id ?? VISITOR_BODY_KIND,
    ...traits,
    needs: policy.playerNeeds ? (profile?.needs ?? ["food", "water"]) : [],
    ...(profile?.mendedBy && { mendedBy: profile.mendedBy }),
    ...(tiredness && { tiredness: { limit: tiredness.limit, restMs: tiredness.restMs } }),
  };
}
