import type { EventId, ObjectId, SpaceId } from "@clockgrove/contracts";
import {
  createWorldState,
  DomainValidationError,
  type Holder,
  type VisitorBody,
  type VisitorIdentity,
  visitorKey,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import type { VisitorSenses, VisitorTransition } from "./knowledge.js";
import type { Possession } from "./possessions.js";

/**
 * A world's visitors, what is held and what burns, read from its state. A live world answers from its
 * indexes (`LiveWorld.visitors`), any other state by a walk (`visitorsOf`).
 */
export interface WorldVisitors {
  readonly body: (visitor: VisitorIdentity) => VisitorBody | undefined;
  /** Every body that uses a persona, in key order. */
  readonly using: (personaId: string) => readonly VisitorBody[];
  /** Every body in a room, in key order. */
  readonly standing: (spaceId: string) => readonly VisitorBody[];
  readonly all: () => readonly VisitorBody[];
  /** Everything held, in ID order. */
  readonly held: () => readonly Possession[];
  /** What the personas and characters `holders` name hold, in ID order. */
  readonly heldBy: (holders: Iterable<string>) => readonly Possession[];
  readonly burning: () => readonly ObjectId[];
}

export const holderId = (holder: Holder): string =>
  holder.kind === "persona" ? holder.personaId : holder.objectId;

export const byId = (left: { readonly objectId: string }, right: { readonly objectId: string }) =>
  left.objectId < right.objectId ? -1 : left.objectId > right.objectId ? 1 : 0;

export const possessionOf = ({ objectId, heldBy }: WorldEntity): Possession[] =>
  heldBy === undefined ? [] : [{ objectId, holder: heldBy }];

const known = new WeakMap<WorldState, WorldVisitors>();

/** The visitors of a state no live world holds. The first question walks its things. */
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
    held: () => held,
    heldBy: (holders) => {
      const wanted = new Set(holders);
      return held.filter(({ holder }) => wanted.has(holderId(holder)));
    },
    burning: () => burning,
  };
}

/** What a visitor's rules know of the world: what burns, and what this visitor alone found and used. */
export function sensesOf(
  visitors: Pick<WorldVisitors, "body" | "burning">,
  visitor: VisitorIdentity | undefined,
): VisitorSenses {
  const body = visitor && visitors.body(visitor);
  return {
    burning: visitors.burning(),
    discoveries: (body?.discoveries ?? []).map((objectId) => ({
      kind: "discovered",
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
  enter(body.spaceId);
  return route;
}

const identityOf = ({ principalId, worldMembershipId, personaId }: VisitorIdentity) => ({
  principalId,
  worldMembershipId,
  personaId,
});

function withBody(state: WorldState, body: VisitorBody): WorldState {
  const key = visitorKey(body);
  const visitors = [
    ...(state.visitors ?? []).filter((other) => visitorKey(other) !== key),
    body,
  ].sort((left, right) => (visitorKey(left) < visitorKey(right) ? -1 : 1));
  return createWorldState({ ...state, visitors });
}

function bodyIn(state: WorldState, visitor: VisitorIdentity): VisitorBody {
  const key = visitorKey(visitor);
  const body = state.visitors?.find((other) => visitorKey(other) === key);
  if (body === undefined) throw new DomainValidationError("state.visitors", "no such visitor");
  return body;
}

/** The state once a visitor joined or went through an exit, as `placedBy` records. */
export function placeBody(
  state: WorldState,
  visitor: VisitorIdentity,
  transition: VisitorTransition,
  placedBy: EventId,
): WorldState {
  const key = visitorKey(visitor);
  const others = (state.visitors ?? []).filter(
    (other) => other.personaId === visitor.personaId && visitorKey(other) !== key,
  );
  const last = others.reduce((turn, other) => Math.max(turn, other.turn), 0);
  if (transition.kind === "joined") {
    if (state.visitors?.some((other) => visitorKey(other) === key))
      throw new DomainValidationError("state.visitors", "the visitor has already joined");
    return withBody(state, {
      ...identityOf(visitor),
      spaceId: transition.spaceId,
      placedBy,
      turn: last + 1,
      discoveries: [],
      crossings: [],
    });
  }
  const { fromSpaceId, spaceId, exit } = transition;
  const body = bodyIn(state, visitor);
  if (body.spaceId !== fromSpaceId)
    throw new DomainValidationError("state.visitors", "the visitor was elsewhere");
  const gone = body.crossings.some(
    (one) => one.fromSpaceId === fromSpaceId && one.spaceId === spaceId && one.exit === exit,
  );
  return withBody(state, {
    ...body,
    spaceId,
    placedBy,
    turn: body.turn > last ? body.turn : last + 1,
    crossings: gone ? body.crossings : [...body.crossings, { fromSpaceId, spaceId, exit }],
  });
}

/** The state once a visitor found a hidden thing: theirs to know, and no fact of the thing. */
export function recordDiscovery(
  state: WorldState,
  visitor: VisitorIdentity,
  objectId: ObjectId,
): WorldState {
  const body = bodyIn(state, visitor);
  return body.discoveries.includes(objectId)
    ? state
    : withBody(state, { ...body, discoveries: [...body.discoveries, objectId] });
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
  return createWorldState({ ...state, entities });
}

/** The state once a thing was lit or put out. */
export function recordFlame(state: WorldState, objectId: ObjectId, burning: boolean): WorldState {
  return withThing(state, objectId, ({ burning: _, ...thing }) =>
    burning ? { ...thing, burning } : thing,
  );
}

/** The state once a thing came into someone's hands, or, for `null`, left them. */
export function recordHolder(
  state: WorldState,
  objectId: ObjectId,
  holder: Holder | null,
): WorldState {
  return withThing(state, objectId, ({ heldBy: _, ...thing }) =>
    holder === null ? thing : { ...thing, heldBy: holder },
  );
}

/** Where a visitor stands, or `null` before they join. */
export const standingIn = (body: VisitorBody | undefined): SpaceId | null => body?.spaceId ?? null;
