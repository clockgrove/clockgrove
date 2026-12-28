import {
  decodeOpaqueId,
  type ObjectId,
  type SpaceId,
  type WorldPersonaId,
} from "@clockgrove/contracts";
import {
  bracesAfter,
  createWorldState,
  DomainValidationError,
  goneTo,
  isBorne,
  samePerson,
  type VisitorIdentity,
  visitorKey,
  type WorldEntity,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
import { bankPlacement } from "../banking.js";
import { recordHolder } from "../bodies.js";
import type { VisitorFamily } from "../family.js";
import { tiedToAnother } from "../fastenings.js";
import { discovered, type VisitorObserver } from "../knowledge.js";
import { fitDenial } from "../loads.js";
import { visitorMatches, visitorQuestion } from "../names.js";
import { consentDenial } from "../owning.js";
import { ceilingOf, type InstalledMap, resolve } from "../possessions.js";
import { sharedGamesOf } from "../recall.js";
import { visitorHandle, visitorItemById, visitorItemsOf } from "../things.js";

declare module "../family.js" {
  interface VisitorFamilies {
    recalling: true;
  }
}

export const recallingFamily: VisitorFamily<"recalling"> = {
  id: "recalling",
  // Calling one thing back takes as long as picking it up.
  lengths: { recall: 10_000 },
};

export interface RecallRequest extends VisitorIdentity {
  kind: "recall-request";
  roles: readonly string[];
  spaceId: SpaceId;
  objectId: ObjectId;
  from: SpaceId;
  home: SpaceId;
  last: WorldPersonaId;
  shared: boolean;
  held: boolean;
  known: readonly ObjectId[];
}

export function recallRequestOf(value: unknown) {
  if (value && typeof value === "object" && "kind" in value && value.kind === "recall-request") {
    const {
      principalId,
      worldMembershipId,
      personaId,
      roles,
      spaceId,
      objectId,
      from,
      home,
      last,
      shared,
      held,
      known,
    } = value as Record<string, unknown>;
    if (
      typeof shared !== "boolean" ||
      typeof held !== "boolean" ||
      !Array.isArray(roles) ||
      !roles.every((role) => typeof role === "string") ||
      !Array.isArray(known)
    )
      throw new DomainValidationError("recall", "invalid request");
    return {
      kind: "recall-request",
      principalId: decodeOpaqueId(principalId, "PrincipalId"),
      worldMembershipId: decodeOpaqueId(worldMembershipId, "WorldMembershipId"),
      personaId: decodeOpaqueId(personaId, "WorldPersonaId"),
      spaceId: decodeOpaqueId(spaceId, "SpaceId"),
      objectId: decodeOpaqueId(objectId, "ObjectId"),
      from: decodeOpaqueId(from, "SpaceId"),
      home: decodeOpaqueId(home, "SpaceId"),
      last: decodeOpaqueId(last, "WorldPersonaId"),
      shared,
      held,
      roles,
      known: known.map((id) => decodeOpaqueId(id, "ObjectId")),
    } satisfies RecallRequest;
  }
  return undefined;
}

type Caller = VisitorObserver & VisitorIdentity & { spaceId: SpaceId };
interface Recall {
  kind: "recalled";
  objectId: ObjectId;
  containerId?: ObjectId;
}

export function recallFactOf(value: unknown): Recall | undefined {
  if (!value || typeof value !== "object" || !("kind" in value) || value.kind !== "recalled")
    return;
  if (!("objectId" in value)) throw new DomainValidationError("recall", "missing object");
  return {
    kind: "recalled",
    objectId: decodeOpaqueId(value.objectId, "ObjectId"),
    ...("containerId" in value && { containerId: decodeOpaqueId(value.containerId, "ObjectId") }),
  };
}

function recallRoot(entities: ReadonlyMap<string, WorldEntity>, thing: WorldEntity) {
  let outer = thing;
  while (outer.containment?.containerId) {
    const parent = entities.get(outer.containment.containerId);
    if (!parent) return;
    outer = parent;
  }
  return outer;
}

export function answerRecall(
  policy: InstalledMap,
  state: WorldState,
  request: RecallRequest,
  depart: boolean,
) {
  const { objectId, last, from, home, shared, held, roles, personaId, known } = request;
  const thing = state.entities.find((t) => t.objectId === objectId);
  if (
    request.spaceId !== policy.entrySpaceId ||
    !thing ||
    thing.spaceId !== from ||
    thing.carriage?.last !== last ||
    thing.carriage.spaceId !== home
  )
    return;
  const root = recallRoot(new Map(state.entities.map((t) => [t.objectId, t])), thing);
  if (
    !root ||
    isBorne(state, root.objectId) ||
    bankPlacement(policy, objectId, thing.containment?.containerId)
  )
    return;
  const holder = root.heldBy;
  if (
    held
      ? holder?.kind !== "persona" || holder.personaId !== last
      : holder || state.visitors?.some((v) => v.personaId === last && (v.spaceId || v.steppedOut))
  )
    return;
  if (shared && !thing.carriage.witnesses?.includes(visitorKey(request))) return;
  const senses = {
    burning: [],
    crossings: [],
    discoveries: known.map((objectId) => ({ kind: "discovered" as const, personaId, objectId })),
  };
  const caller = { ...request, senses };
  const moving = authorizedRecall(policy, state, caller, roles, thing, shared);
  if (!moving) return;
  return depart ? { depart: true as const } : returnHere(policy, state, thing, moving);
}

function loose(
  entities: Map<string, WorldEntity>,
  thing: WorldEntity,
  moving?: ReadonlySet<string>,
) {
  for (let at: WorldEntity | undefined = thing; at; ) {
    if (at.heldBy || moving?.has(at.objectId)) return false;
    const parent: ObjectId | undefined = at.containment?.containerId;
    if (!parent) return true;
    at = entities.get(parent);
  }
  return false;
}

/** Only a name the caller can use may identify a hidden thing, even across rooms. */
export function recallChoices(
  policy: InstalledMap,
  state: WorldState,
  caller: Caller,
  mode: "menu" | "command" = "menu",
) {
  if (caller.spaceId !== policy.entrySpaceId || (state.visitors?.length ?? 0) < 2) return [];
  const entities = new Map<string, WorldEntity>(state.entities.map((t) => [t.objectId, t]));
  const games = sharedGamesOf(policy, state, caller);
  const present = new Set(
    state.visitors?.filter((v) => v.spaceId || v.steppedOut).map((v) => v.personaId),
  );
  return visitorItemsOf(policy, entities.keys()).flatMap((item) => {
    const thing = entities.get(item.id);
    if (!thing?.carriage?.last || (item.discoverBy && !discovered(caller, item.id))) return [];
    const outer = recallRoot(entities, thing);
    if (!outer) return [];
    const holder = outer.heldBy;
    if (games.length || (thing.carriage.witnesses && state.games?.open.length)) {
      if (
        !thing.carriage.witnesses?.includes(visitorKey(caller)) ||
        !games.some((g) => g.players.length > 1) ||
        (holder?.kind === "persona" && holder.personaId === caller.personaId)
      )
        return [];
      // A menu must not tell a witness about distant drops, gifts or departures.
      if (mode === "menu") return [{ thing, item, outer, id: visitorHandle(policy, item) }];
      if (
        thing.carriage.last === caller.personaId ||
        (holder?.kind === "persona" && holder.personaId !== thing.carriage.last) ||
        !state.visitors?.some(
          (body) =>
            body.personaId === thing.carriage?.last &&
            (!holder || body.spaceId === thing.spaceId) &&
            games.some((g) => g.players.some((p) => samePerson(p, body))),
        )
      )
        return [];
    }
    if (
      holder
        ? holder.kind !== "persona" || holder.personaId === caller.personaId
        : present.has(thing.carriage.last) || !loose(entities, thing)
    )
      return [];
    if (
      bankPlacement(policy, item.id, thing.containment?.containerId) ||
      isBorne(state, outer.objectId)
    )
      return [];
    return [{ thing, item, outer, id: visitorHandle(policy, item) }];
  });
}

export function applyRecall(state: WorldState, fact: Recall) {
  const { objectId, containerId } = fact;
  const home = state.entities.find((t) => t.objectId === objectId)?.carriage;
  if (!home) throw new DomainValidationError("recall", "missing home");
  const moving = withContents(state.entities, [objectId]);
  const released = recordHolder(state, objectId, null);
  const entities = released.entities.map((thing) => {
    if (!moving.has(thing.objectId)) return thing;
    const moved = goneTo(thing, home.spaceId, home.pose);
    if (thing.objectId !== objectId) return moved;
    const { last: _, ...carriage } = home;
    const { containerId: _old, ...base } = thing.containment!;
    return { ...moved, carriage, containment: { ...base, ...(containerId && { containerId }) } };
  });
  return createWorldState(bracesAfter(state, { ...released, entities }));
}

export function selectRecall(
  policy: InstalledMap,
  state: WorldState,
  caller: Caller,
  target: string,
) {
  const no = (code: string, reason: string) => ({ ok: false as const, code, reason });
  if ((state.visitors?.length ?? 0) < 2) return no("policy-denied", "Recall is for shared play.");
  if (caller.spaceId !== policy.entrySpaceId)
    return no("not-at-entry", "Call things back from the entry.");
  const choices = recallChoices(policy, state, caller, "command");
  const visible = recallChoices(policy, state, caller).map(({ id, item }) => ({
    id,
    name: item.name,
  }));
  const matches = visitorMatches(visible, target);
  if (matches.length > 1) return { ok: false as const, ...visitorQuestion(matches) };
  target = matches[0]?.id ?? target;
  const exact = visitorItemById(policy, target);
  const names = choices.filter(({ item }) => item.name.toLowerCase() === target.toLowerCase());
  const choice = exact
    ? choices.find(({ item }) => item === exact)
    : (choices.find(({ id }) => id === target) ?? (names.length === 1 ? names[0] : undefined));
  if (!choice) return no("not-held", "There is nothing to call back by that name.");
  return {
    ok: true as const,
    thing: choice.thing,
    outer: choice.outer,
    shared: sharedGamesOf(policy, state, caller).length > 0,
  };
}

export function decideRecall(
  policy: InstalledMap,
  state: WorldState,
  caller: Caller,
  roles: readonly string[],
  target: string,
) {
  const choice = selectRecall(policy, state, caller, target);
  if (!choice.ok) return choice;
  const moving = authorizedRecall(policy, state, caller, roles, choice.thing, choice.shared);
  return moving ? returnHere(policy, state, choice.thing, moving) : unavailable;
}

const unavailable = {
  ok: false as const,
  code: "unavailable",
  reason: "That cannot be called back.",
};

function authorizedRecall(
  policy: InstalledMap,
  state: WorldState,
  caller: Caller,
  roles: readonly string[],
  thing: WorldEntity,
  shared: boolean,
) {
  const { objectId, spaceId } = thing;
  const home = thing.carriage!;
  const moving = withContents(state.entities, [objectId]);
  const objects = state.entities.filter((t) => moving.has(t.objectId));

  if (
    !thing.containment ||
    objects.some(
      (t) => t.movement?.status === "active" || (t.lifecycle && t.lifecycle.status !== "active"),
    ) ||
    consentDenial(policy, state, caller, moving) ||
    tiedToAnother(policy, state, objectId)
  )
    return;

  const crossing = spaceId !== home.spaceId;
  if (
    objects.some((t) => {
      const ceiling = ceilingOf(policy, t.archetypeId);
      return ceiling === "anchored" || (crossing && ceiling !== "world");
    }) ||
    resolve(
      policy,
      { ...caller, spaceId: shared ? caller.spaceId : spaceId, roles },
      shared
        ? { kind: "recall", from: spaceId, home: home.spaceId }
        : crossing
          ? { kind: "crossSpace", spaceId: home.spaceId }
          : { kind: "moveWithinSpace" },
      objects,
    ).denial
  )
    return;
  return moving;
}

function returnHere(
  policy: InstalledMap,
  state: WorldState,
  thing: WorldEntity,
  moving: ReadonlySet<string>,
) {
  const fact = recallPlacement(policy, state, thing, moving);
  try {
    return { ok: true as const, state: applyRecall(state, fact), fact };
  } catch (error) {
    if (error instanceof DomainValidationError) return unavailable;
    throw error;
  }
}

export function recallPlacement(
  policy: InstalledMap,
  state: WorldState,
  thing: WorldEntity,
  moving: ReadonlySet<string>,
) {
  const { objectId } = thing;
  const home = thing.carriage!;
  const entities = new Map<string, WorldEntity>(state.entities.map((t) => [t.objectId, t]));
  const box = home.containerId && entities.get(home.containerId);
  const fits =
    box?.containment &&
    box.spaceId === home.spaceId &&
    loose(entities, box, moving) &&
    state.entities.filter(
      (t) => t.containment?.containerId === box.objectId && t.objectId !== objectId,
    ).length < box.containment.capacity &&
    !(policy.carrying && fitDenial(policy, state, objectId, box.objectId));
  const fact: Recall = { kind: "recalled", objectId, ...(fits && { containerId: box.objectId }) };
  return fact;
}
