import type { EventId, ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  afterBodyPlacement,
  carriedFrom,
  clearExposure,
  createWorldState,
  DomainValidationError,
  findEntity,
  type Holder,
  holderKey,
  placedMaterials,
  recordColdCrossings,
  rememberedPlaces,
  sha256Hex,
  type VisitorBody,
  type VisitorIdentity,
  visitorKey,
  type WorldEntity,
  type WorldState,
  withContents,
  withoutLiftsOf,
} from "@clockgrove/domain";
import { isBroughtArchetype } from "../brought.js";
import { canonicalBytes } from "../canonical.js";
import {
  emptyVisitorSenses,
  placeAfter,
  placeBefore,
  type VisitorSenses,
  type VisitorTransition,
} from "./knowledge.js";
import type { VisitorMap } from "./map.js";
import type { Possession } from "./possessions.js";

/**
 * A world's visitors, what is held and what burns, read from its state. A live world answers from its
 * indexes (`LiveWorld.visitors`), any other state by a walk (`visitorsOf`).
 */
// package-export
export interface WorldVisitors {
  readonly body: (visitor: VisitorIdentity) => VisitorBody | undefined;
  /** Every body that uses a persona, in key order. */
  readonly using: (personaId: string) => readonly VisitorBody[];
  /** Every body in a room, in key order. */
  readonly standing: (spaceId: string) => readonly VisitorBody[];
  /** Every body, those of visitors who left the world among them, in key order. */
  readonly all: () => readonly VisitorBody[];
  /** Whether a visitor has an active instruction. */
  readonly instructed?: () => boolean;
  /** Whether two different players have ever been here: until then no one's consent is asked. A place
   * of a divided world may know only some of them (`withSharedWorld`). */
  readonly shared: () => boolean;
  /** Everything held, in ID order. */
  readonly held: () => readonly Possession[];
  /** What the personas and characters `holders` name hold, in ID order. */
  readonly heldBy: (holders: Iterable<string>) => readonly Possession[];
  readonly burning: () => readonly ObjectId[];
  /** Whether a player brought this thing in, as its archetype says: a pack may name its things anything. */
  readonly isBrought: (objectId: string) => boolean;
}

export const holderId = (holder: Holder): string =>
  holder.kind === "persona" ? holder.personaId : holder.objectId;

export const byId = (left: { readonly objectId: string }, right: { readonly objectId: string }) =>
  left.objectId < right.objectId ? -1 : left.objectId > right.objectId ? 1 : 0;

export const possessionOf = ({ objectId, heldBy, carriage }: WorldEntity): Possession[] =>
  heldBy === undefined
    ? []
    : [{ objectId, holder: heldBy, ...(carriage?.gift && { gift: true as const }) }];

const known = new WeakMap<WorldState, WorldVisitors>();

/** The visitors of a state no live world holds. The first question walks its things. */
// package-export
export function visitorsOf(state: WorldState): WorldVisitors {
  let visitors = known.get(state);
  if (visitors === undefined) known.set(state, (visitors = walk(state)));
  return visitors;
}

function walk({ visitors: bodies = [], entities }: WorldState): WorldVisitors {
  const byKey = new Map(bodies.map((body) => [visitorKey(body), body]));
  const held = entities.flatMap(possessionOf).sort(byId);
  const burning = entities.flatMap((thing) => (thing.burning ? [thing.objectId] : [])).sort();
  return {
    body: (visitor) => byKey.get(visitorKey(visitor)),
    using: (personaId) => bodies.filter((body) => body.personaId === personaId),
    standing: (spaceId) => bodies.filter((body) => body.spaceId === spaceId),
    all: () => bodies,
    instructed: () => bodies.some((body) => body.standing && "instruction" in body.standing),
    shared: () => bodies.some(({ principalId }) => principalId !== bodies[0]!.principalId),
    held: () => held,
    heldBy: (holders) => {
      const wanted = new Set(holders);
      return held.filter(({ holder }) => wanted.has(holderId(holder)));
    },
    burning: () => burning,
    isBrought: (id) =>
      entities.some(
        ({ objectId, archetypeId }) => objectId === id && isBroughtArchetype(archetypeId),
      ),
  };
}

/** What a visitor's rules know of the world: what burns, and what this visitor alone found and used. */
// package-export
export function sensesOf(
  visitors: Pick<WorldVisitors, "body" | "burning"> & Partial<Pick<WorldVisitors, "heldBy">>,
  visitor: VisitorIdentity | undefined,
): VisitorSenses {
  const body = visitor && visitors.body(visitor);
  if (body?.steppedOut?.mode === "out") return emptyVisitorSenses;
  // Every personal discovery distinguishes its member, even after it leaves the hand.
  const shown = body?.discoveries;
  const touched = new Set(body?.touchFinds);
  return {
    ...(shown?.length && { shown }),
    ...(body?.felt && { felt: body.felt }),
    ...(body?.places && { places: body.places }),
    burning: visitors.burning(),
    discoveries: (body?.discoveries ?? []).map((objectId) => ({
      kind: "discovered",
      ...(touched.has(objectId) && { touch: true as const }),
      personaId: body!.personaId,
      objectId,
    })),
    crossings: (body?.crossings ?? []).map((crossing) => ({
      kind: "moved",
      personaId: body!.personaId,
      ...crossing,
    })),
  };
}

/** The rooms a visitor has been in, in the order first entered, each with the exits they took there. */
// package-export
export function visitorRoute(
  body: Pick<VisitorBody, "crossings" | "spaceId"> | undefined,
): ReadonlyMap<string, ReadonlySet<string>> {
  const route = new Map<string, Set<string>>();
  if (body === undefined) return route;
  const enter = (spaceId: string) => {
    let exits = route.get(spaceId);
    if (exits === undefined) route.set(spaceId, (exits = new Set()));
    return exits;
  };
  for (const { fromSpaceId, spaceId, exit } of body.crossings) {
    enter(fromSpaceId).add(exit);
    enter(spaceId);
  }
  if (isPlaced(body)) enter(body.spaceId);
  return route;
}

const identityOf = ({ principalId, worldMembershipId, personaId }: VisitorIdentity) => ({
  principalId,
  worldMembershipId,
  personaId,
});

// package-export
export function withBody(state: WorldState, body: VisitorBody): WorldState {
  const key = visitorKey(body);
  const visitors = [
    ...(state.visitors ?? []).filter((other) => visitorKey(other) !== key),
    body,
  ].sort((left, right) => (visitorKey(left) < visitorKey(right) ? -1 : 1));
  return createWorldState(recordColdCrossings({ ...state, visitors }));
}

export { heldAtBody } from "@clockgrove/domain";

function dropHeldFor(state: WorldState, personaId: WorldPersonaId) {
  for (const root of state.entities)
    if (root.heldFor === personaId && root.heldBy?.kind === "character")
      state = recordHolder(state, root.objectId, null, { leftOnDeparture: true });
  return state;
}

export function withPlacedBody(state: WorldState, body: VisitorBody, moved = true) {
  const visitors =
    state.visitors?.map((other) =>
      other.personaId === body.personaId ? afterBodyPlacement(state, other, false) : other,
    ) ?? [];
  return withBody({ ...state, visitors }, afterBodyPlacement(state, body, moved));
}

function bodyIn(state: WorldState, visitor: VisitorIdentity): VisitorBody {
  const key = visitorKey(visitor);
  const body = state.visitors?.find((other) => visitorKey(other) === key);
  if (body === undefined) throw new DomainValidationError("state.visitors", "no such visitor");
  return body;
}

/**
 * The state once a visitor joined, went through an exit or left the world, as `placedBy` records. One
 * who left has no place, and still knows what they found and the ways they went when they come back.
 */
// package-export
export function placeBody(
  state: WorldState,
  visitor: VisitorIdentity,
  transition: VisitorTransition & Pick<VisitorBody, "places">,
  placedBy: EventId,
  policy?: Pick<VisitorMap, "playerNeeds">,
  /** How they were when they left the world from another of its places. */
  from?: Pick<
    VisitorBody,
    "playerName" | "needs" | "knowHow" | "lessons" | "tiredUntil" | "moves" | "stallPaidOnce"
  >,
): WorldState {
  const key = visitorKey(visitor);
  const body = state.visitors?.find((other) => visitorKey(other) === key);
  if (standingIn(body) !== placeBefore(transition))
    throw new DomainValidationError("state.visitors", "the visitor was elsewhere");
  const others = (state.visitors ?? []).filter(
    (other) => other.personaId === visitor.personaId && other !== body,
  );
  if (
    (transition.kind === "left" ||
      (transition.kind === "moved" && transition.crossing === "departs")) &&
    !others.some(isPlaced)
  )
    state = dropHeldFor(state, visitor.personaId);
  const last = others.reduce((turn, other) => Math.max(turn, other.turn), 0);
  const { turn = 0, discoveries = [], crossings = [] } = body ?? {};
  const crossing = transition.kind === "moved" ? transition.crossing : undefined;
  // The place they come to remembers the way they came; whoever is turned back went none.
  const stays = transition.kind === "moved" && crossing !== "departs";
  const way = transition.kind === "moved" &&
    transition.exit &&
    (crossing === undefined || crossing === "arrives") && {
      fromSpaceId: transition.fromSpaceId,
      spaceId: transition.spaceId,
      exit: transition.exit,
    };
  const moves = (from?.moves ?? body?.moves ?? 0) + Number(way && way.fromSpaceId !== way.spaceId);
  const gone =
    !way ||
    crossings.some(
      (one) =>
        one.fromSpaceId === way.fromSpaceId && one.spaceId === way.spaceId && one.exit === way.exit,
    );
  // Whoever goes through a way alone, or leaves the world, lifts nothing any more.
  const person: Holder = { kind: "persona", personaId: visitor.personaId };
  // Whoever comes to a persona others have used knows what it knows, and is as tired.
  const playerName = from?.playerName ?? body?.playerName;
  const { knowHow, lessons, tiredUntil } = from ?? body ?? others[0] ?? {};
  const stallTerm = body?.stallTerm ?? others.find((row) => row.stallTerm)?.stallTerm;
  const needs =
    from?.needs ??
    body?.needs ??
    (policy?.playerNeeds && {
      hunger: 0,
      hungerRemainder: 0n,
      wetness: 0,
      wetnessRemainder: 0n,
      thirst: 0,
      thirstRemainder: 0n,
      health: 10000,
      healthRemainder: 0n,
      integratedAt: state.simulationTime,
      worn: [],
    });
  return withPlacedBody(
    crossing === "arrives" || crossing === "returns"
      ? state
      : withoutLiftsOf(state, {
          person,
          leaving: transition.kind === "left",
          others,
          from: body?.spaceId ?? null,
          ...(transition.kind === "moved" && { crossing: transition.exit }),
        }),
    {
      ...identityOf(visitor),
      ...(body?.activity && { activity: body.activity }),
      ...(playerName && { playerName }),
      ...((from?.stallPaidOnce ||
        body?.stallPaidOnce ||
        others.some((row) => row.stallPaidOnce)) && { stallPaidOnce: true }),
      ...(stallTerm && { stallTerm }),
      ...(needs && {
        needs: stays
          ? body?.spaceId === placeAfter(transition)
            ? needs
            : clearExposure(needs)
          : {
              ...clearExposure(needs),
              integratedAt: state.simulationTime,
              worn: [],
            },
      }),
      ...(knowHow && { knowHow }),
      ...(lessons && { lessons }),
      ...(tiredUntil !== undefined && { tiredUntil }),
      spaceId: placeAfter(transition),
      placedBy,
      // A refusal restores the original membership. Only an accepted arrival changes it.
      ...(body?.harmAgreement &&
        stays &&
        crossing !== "arrives" && { harmAgreement: body.harmAgreement }),
      ...(body?.steppedOut && stays && { steppedOut: body.steppedOut }),
      ...(body?.standing && transition.kind !== "left" && stays && { standing: body.standing }),
      ...(body?.coverId && { coverId: body.coverId }),
      ...(moves > 0 && { moves }),
      turn: turn > last ? turn : last + 1,
      discoveries,
      ...(body?.touchFinds && { touchFinds: body.touchFinds }),
      // What they felt lies in the room they felt it in.
      ...(body?.felt && body.spaceId === placeAfter(transition) && { felt: body.felt }),
      ...rememberedPlaces(body, transition.places),
      crossings: gone ? crossings : [...crossings, way],
    },
    crossing !== "returns",
  );
}

/** Keep a follow order bound to one player without publishing their membership. */
// package-export
export function followBinding(visitor: VisitorIdentity): string {
  return `sha256:${sha256Hex(canonicalBytes(visitorKey(visitor)))}`;
}

/** Apply a recorded departure without changing the event that proves membership. */
// package-export
export function stepOutBody(
  state: WorldState,
  visitor: VisitorIdentity,
  cause: EventId,
  policy: Pick<VisitorMap, "steppedOutBody">,
  leader?: VisitorIdentity,
  declaredBy?: VisitorIdentity["personaId"],
): WorldState {
  const body = bodyIn(state, visitor);
  if (!body.spaceId || body.steppedOut)
    throw new DomainValidationError("state.visitors", "visitor cannot step out");
  const mode = policy.steppedOutBody ?? "live";
  const steppedOut = { mode, cause, ...(declaredBy && { declaredBy }) };
  if (mode === "live") return withBody(state, { ...body, steppedOut });
  if (mode === "follow") {
    if (
      !leader ||
      visitorKey(leader) === visitorKey(body) ||
      visitorsOf(state).body(leader)?.spaceId !== body.spaceId
    )
      return withBody(state, { ...body, steppedOut: { ...steppedOut, mode: "live" } });
    return withBody(state, {
      ...body,
      steppedOut,
      standing: {
        cause,
        instruction: { kind: "follow", personaId: leader.personaId },
        leader: followBinding(leader),
      },
    });
  }
  const { standing: _, ...rest } = body;
  const others = visitorsOf(state)
    .using(body.personaId)
    .filter((other) => other !== body);
  const person: Holder = { kind: "persona", personaId: body.personaId };
  if (!others.some(isPlaced)) state = dropHeldFor(state, body.personaId);
  const released = withoutLiftsOf(state, { person, others, from: body.spaceId, leaving: true });
  // Holdings belong to a persona. A second body in the same room can still hold them.
  const entities = released.entities.map((thing) => {
    if (
      thing.heldBy?.kind !== "persona" ||
      thing.heldBy.personaId !== body.personaId ||
      others.some((other) => other.spaceId === thing.spaceId)
    )
      return thing;
    const { heldBy: _, ...dropped } = thing;
    return { ...dropped, leftOnDeparture: true as const };
  });
  return withPlacedBody(
    { ...released, entities },
    {
      ...rest,
      ...(rest.needs && { needs: { ...clearExposure(rest.needs), worn: [] } }),
      spaceId: null,
      steppedOut: { ...steppedOut, returnTo: body.spaceId },
    },
  );
}

/** Restore the saved room or stay where play took the body. Never reclaim dropped things. */
// package-export
export function returnBody(state: WorldState, visitor: VisitorIdentity): WorldState {
  const { steppedOut, standing, ...body } = bodyIn(state, visitor);
  if (!steppedOut) return state;
  return withBody(state, {
    ...body,
    ...(body.needs &&
      steppedOut.mode === "out" && {
        needs: { ...body.needs, integratedAt: state.simulationTime },
      }),
    spaceId: steppedOut.returnTo ?? body.spaceId,
    ...(standing && standing.cause !== steppedOut.cause && { standing }),
  });
}

/** Only a placed visitor may set or finish an instruction. */
// package-export
export function recordStanding(
  state: WorldState,
  visitor: VisitorIdentity,
  standing: NonNullable<VisitorBody["standing"]>,
): WorldState {
  const body = bodyIn(state, visitor);
  if (!body.spaceId) throw new DomainValidationError("state.visitors", "visitor is not here");
  return withBody(state, { ...body, standing });
}

/** Apply a visitor's recorded choice of cover until their next placement. */
// package-export
export function recordCover(
  state: WorldState,
  visitor: VisitorIdentity,
  coverId: ObjectId,
): WorldState {
  return withBody(state, { ...bodyIn(state, visitor), coverId });
}

/** The state once a visitor found a hidden thing: theirs to know, and no fact of the thing. */
// package-export
export function recordDiscovery(
  state: WorldState,
  visitor: VisitorIdentity,
  objectId: ObjectId,
  touch?: true,
): WorldState {
  const body = bodyIn(state, visitor);
  return body.discoveries.includes(objectId)
    ? state
    : withBody(state, {
        ...body,
        discoveries: [...body.discoveries, objectId],
        ...(touch && { touchFinds: [...(body.touchFinds ?? []), objectId] }),
      });
}

/** The state once a visitor felt an ordinary thing in the dark, until they leave its room. */
// package-export
export function recordFelt(
  state: WorldState,
  visitor: VisitorIdentity,
  objectId: ObjectId,
): WorldState {
  const body = bodyIn(state, visitor);
  return body.felt?.includes(objectId)
    ? state
    : withBody(state, { ...body, felt: [...(body.felt ?? []), objectId] });
}

/** What was moved is no longer where anyone felt it. */
function withoutFelt(state: WorldState, objectId: ObjectId): WorldState {
  if (!state.visitors?.some(({ felt }) => felt?.includes(objectId))) return state;
  return {
    ...state,
    visitors: state.visitors.map(({ felt, ...body }) => {
      const kept = felt?.filter((id) => id !== objectId);
      return kept?.length ? { ...body, felt: kept } : body;
    }),
  };
}

function withThing(
  state: WorldState,
  objectId: ObjectId,
  change: (thing: WorldEntity) => WorldEntity,
): WorldState {
  const index = state.entities.findIndex((thing) => thing.objectId === objectId);
  if (index < 0) throw new DomainValidationError("state.entities", "no such thing");
  const entities = [...state.entities];
  entities[index] = change(entities[index]!);
  return createWorldState(recordColdCrossings({ ...state, entities }));
}

/** The state once a thing was lit or put out. */
// package-export
export function recordFlame(
  state: WorldState,
  objectId: ObjectId,
  burning: boolean,
  light?: WorldEntity["light"],
): WorldState {
  return withThing(state, objectId, ({ burning: _, light: _light, ...thing }) =>
    burning ? { ...thing, burning, ...(light && { light }) } : thing,
  );
}

/** The state once a thing came into someone's hands, or, for `null`, left them. */
// package-export
export function recordHolder(
  state: WorldState,
  objectId: ObjectId,
  holder: Holder | null,
  move?: {
    fromContainer?: ObjectId;
    leftOnDeparture?: true;
    put?: boolean;
    by?: Holder;
    heldFor?: WorldPersonaId;
    gift?: boolean;
    witnesses?: readonly string[] | undefined;
    seenInside?: readonly (readonly [string, readonly string[]])[] | undefined;
  },
): WorldState {
  const facts = state.fastenings;
  if (facts?.bars?.some((b) => b.objectId === objectId || b.targetId === objectId))
    state = {
      ...state,
      fastenings: {
        ...facts,
        bars: facts.bars.filter((b) => b.objectId !== objectId && b.targetId !== objectId),
      },
    };
  if (facts?.braces.some((b) => b.objectId === objectId))
    state = {
      ...state,
      fastenings: { ...facts, braces: facts.braces.filter((b) => b.objectId !== objectId) },
    };
  if (state.visitors?.some((body) => body.needs?.worn.includes(objectId))) {
    state = {
      ...state,
      visitors: state.visitors.map((body) =>
        body.needs?.worn.includes(objectId) &&
        (holder?.kind !== "persona" || holder.personaId !== body.personaId)
          ? {
              ...body,
              needs: { ...body.needs, worn: body.needs.worn.filter((id) => id !== objectId) },
            }
          : body,
      ),
    };
  }
  state = withoutFelt(state, objectId);
  if (!holder && !move?.put && state.elements) {
    const previous = findEntity(state.entities, objectId)?.heldBy;
    if (previous)
      state = placedMaterials(state, withContents(state.entities, [objectId]), holderKey(previous));
  }
  if (holder || move?.put) {
    // A loose thing can go straight into a container. Its new parent is already in state.
    const carried = withContents(state.entities, [objectId]);
    const seenInside = new Map(move?.seenInside);
    let carrier = holder;
    if (move?.put) {
      let parent = findEntity(state.entities, objectId)?.containment?.containerId;
      while (parent) {
        const box = findEntity(state.entities, parent);
        if (box?.heldBy?.kind === "persona") carrier = box.heldBy;
        parent = box?.containment?.containerId;
      }
    }
    const by = holder ?? move?.by;
    if (by) state = placedMaterials(state, carried, holderKey(by));
    state = {
      ...state,
      entities: state.entities.map((thing) => {
        if (!carried.has(thing.objectId)) return thing;
        const containerId =
          thing.objectId === objectId ? move?.fromContainer : thing.containment?.containerId;
        const witnesses =
          thing.objectId === objectId ? move?.witnesses : seenInside.get(thing.objectId);
        const home = carriedFrom(
          thing,
          thing.objectId === objectId || carrier?.kind === "persona"
            ? (carrier ?? undefined)
            : undefined,
          containerId,
        );
        return {
          ...thing,
          carriage:
            carrier?.kind === "persona"
              ? {
                  ...home,
                  ...(witnesses && { witnesses }),
                  ...(move?.gift && thing.objectId === objectId && { gift: true as const }),
                }
              : home,
        };
      }),
    };
  }
  return withThing(
    state,
    objectId,
    ({ heldBy: _, heldFor: _for, leftOnDeparture: _left, ...thing }) =>
      holder === null
        ? move?.leftOnDeparture
          ? { ...thing, leftOnDeparture: true }
          : thing
        : { ...thing, heldBy: holder, ...(move?.heldFor && { heldFor: move.heldFor }) },
  );
}

/**
 * The state as releases before issue 2170 held it, with nothing of its visitors: what those releases
 * hashed, so a hash they recorded is checked against it.
 */
// package-export
export function withoutVisitorFacts({ visitors: _, ...state }: WorldState): WorldState {
  return {
    ...state,
    entities: state.entities.map(
      ({ heldBy: _held, heldFor: _for, burning: _lit, light: _light, ...thing }) => thing,
    ),
  };
}

/** Whether a visitor has a place now: one who left the world has none until they join again. */
// package-export
export function isPlaced<T extends { readonly spaceId: SpaceId | null }>(
  visitor: T,
): visitor is T & { readonly spaceId: SpaceId } {
  return visitor.spaceId !== null;
}

/** Where a visitor stands, or `null` before they join and once they left the world. */
// package-export
export const standingIn = (body: VisitorBody | undefined): SpaceId | null => body?.spaceId ?? null;
