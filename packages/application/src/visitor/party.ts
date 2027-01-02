import {
  borneBy,
  carriedAlong,
  type PlaceCargo,
  personaHolder,
  type VisitorBody,
  type VisitorIdentity,
  visitorKey,
  withContents,
} from "@clockgrove/domain";
import {
  commonsVisitorMap,
  decideLiftCarried,
  decideVisitorAction,
  departureClearance,
  followBinding,
  moveDenial,
  sensesOf,
  type VisitorTransition,
  visitorInventory,
  visitorsOf,
} from "@clockgrove/kernel";
import { heldBy, refused, type VisitorAct } from "./act.js";
import { frameOf, installedMap, movePossessions, refusedMovement } from "./mobility.js";
import { unmetNeed } from "./needs.js";

type Move = Extract<VisitorTransition, { kind: "moved" }>;
type Companion = NonNullable<PlaceCargo["companions"]>[number];

function permitted(act: VisitorAct, body: VisitorBody, moved: Move, joint: boolean) {
  const { state, installed, locked, current } = act;
  const { personaId } = body;
  const roles = locked.visitorRoles?.[visitorKey(body)];
  if (!roles || body.needs?.diedBy) return;
  const { fromSpaceId: from, exit, spaceId } = moved;
  const senses = sensesOf(visitorsOf(state), body);
  const policy = commonsVisitorMap(
    installedMap(installed),
    state.commons,
    personaId,
    state.simulationTime,
    from,
  );
  const way = policy.spaces.find((one) => one.id === from)?.exits.find((one) => one.name === exit);
  const inventory = visitorInventory(current.possessions, personaId);
  if (
    !way ||
    way.to !== spaceId ||
    !decideVisitorAction(
      policy,
      from,
      { kind: "move", exit },
      { state, personaId, senses, possessions: current.possessions },
    ).ok
  )
    return;
  // The joint move has already weighed all hands and checked their support together.
  if (joint) return [];
  if (
    borneBy(state, personaHolder(personaId), from) ||
    moveDenial({ policy, state, personaId, senses }, moved, inventory)
  )
    return;
  if (!inventory.length) return [];
  const held = heldBy(act);
  if (!held.ok) return;
  const going = movePossessions(
    {
      ...act,
      personaId,
      principalId: body.principalId,
      worldMembershipId: body.worldMembershipId,
      senses,
      standingRoles: roles,
    },
    held,
    spaceId,
    exit,
  );
  if (!going.ok) return;
  const baggage = going.payload.objectIds;
  const clearance = departureClearance(
    state,
    act.behavior.policy,
    installed.policy,
    withContents(state.entities, baggage),
    new Set([personaId]),
  );
  return "path" in clearance ? undefined : baggage;
}

/** Index the original orders so each successful mover can call up their own followers. */
export function followersOf(bodies: readonly VisitorBody[]) {
  const byLeader = new Map<string, VisitorBody[]>();
  for (const body of bodies) {
    const { standing } = body;
    if (
      !standing ||
      !("instruction" in standing) ||
      standing.instruction.kind !== "follow" ||
      !standing.leader
    )
      continue;
    const line = byLeader.get(standing.leader) ?? [];
    line.push(body);
    byLeader.set(standing.leader, line);
  }
  return (leader: VisitorIdentity) => byLeader.get(followBinding(leader)) ?? [];
}

/** Carrying commits every bearer to the same way. Only admitted companions lead others. */
export function travellingParty(
  act: VisitorAct,
  body: VisitorBody,
  moved: Move,
  destination: (body: VisitorBody) => Companion | undefined,
) {
  const { state, personaId, current, locked, installed, spaceId } = act;
  const from = moved.fromSpaceId;
  const person = personaHolder(personaId);
  const lift = borneBy(state, person, from);
  const along = new Set<PlaceCargo["entities"][number]["objectId"]>();
  let laden = false;
  if (lift) {
    const carrying = decideLiftCarried(
      installedMap(installed),
      current,
      {
        person,
        spaceId: from,
        roles: act.request.authorityDecision.inputs.roles,
        senses: act.senses,
      },
      { spaceId, frameId: frameOf(installed, spaceId), exit: moved.exit },
      locked.visitorRoles ?? {},
    );
    if (!carrying.ok) return { refusal: refused(carrying) } as const;
    for (const id of carriedAlong(carrying.events[0].payload)) along.add(id);
  } else if (visitorInventory(current.possessions, personaId).length) {
    const held = heldBy(act);
    if (!held.ok) return { refusal: held.refusal } as const;
    const going = movePossessions(act, held, spaceId, moved.exit);
    if (!going.ok) return { refusal: refusedMovement(going) } as const;
    for (const id of going.payload.objectIds) along.add(id);
    laden = !!going.laden;
  }
  const here = visitorsOf(state).standing(from);
  const required = here.filter(
    (one) =>
      visitorKey(one) !== visitorKey(body) &&
      lift?.bearers.some((b) => b.kind === "persona" && b.personaId === one.personaId),
  );
  const followers = followersOf(here);
  const seen = new Set([visitorKey(body)]);
  const queue = [...required, ...followers(body)];
  const companions: Companion[] = [];
  const stopped = new Map<string, string>();
  for (const other of queue) {
    const key = visitorKey(other);
    if (seen.has(key)) continue;
    seen.add(key);
    const joint = required.includes(other);
    const next = destination(other);
    const baggage = next && permitted(act, other, moved, joint);
    if (!next || !baggage) {
      if (joint) return { blocked: true } as const;
      continue;
    }
    if (!joint) {
      const { principalId, worldMembershipId, personaId } = other;
      const reason = unmetNeed(
        { ...act, principalId, worldMembershipId, personaId },
        { kind: "moved", spaceId: moved.spaceId },
      );
      if (reason !== undefined) {
        stopped.set(key, reason);
        continue;
      }
    }
    companions.push(next);
    queue.push(...followers(other));
    for (const id of baggage) along.add(id);
  }
  const jointPersonas = lift?.bearers.flatMap((one) =>
    one.kind === "persona" ? [one.personaId] : [],
  );
  return { companions, stopped, along: [...along], laden, jointPersonas } as const;
}
