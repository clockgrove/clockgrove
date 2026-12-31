import { helperDenial } from "../together.js";
import { passageHeld } from "./fastenings.js";
import { playerMap } from "./player-profile.js";
import { exitDenial, heldWords } from "./ways.js";
// package-export: *

import type { ObjectId, SpaceId, SpatialFrameId, WorldPersonaId } from "@clockgrove/contracts";
import {
  afterSharedCarry,
  borneBy,
  type CharacterEventData,
  characterHolder,
  findEntity,
  type Holder,
  handsOnWays,
  helpingResidents,
  invitation,
  isCharacter,
  type Lift,
  openExchanges,
  openLifts,
  type PersonEventData,
  personIn,
  replacingRequest,
  sameHolder,
  standsIn,
  type VisitorBody,
  visitorKey,
  type WaySupport,
  type WorldEntity,
  type WorldState,
  withInside,
} from "@clockgrove/domain";
import {
  actingAs,
  busyWith,
  climbDenial,
  heldByCharacter,
  mannerOf,
  personName,
  promisedDenial,
  staysInRoom,
} from "./characters.js";
import { commonsVisitorMap } from "./commons-map.js";
import { walkMarks } from "./footprints.js";
import { tiredDenial, workDone } from "./know-how.js";
import {
  bodyKind,
  bodyOf,
  peopleToLift,
  thingName,
  VISITOR_BODY_KIND,
  visitorFact,
} from "./loads.js";
import { decideVisitorMobility } from "./mobility.js";
import { consentDenial } from "./owning.js";
import {
  type InstalledMap,
  type MobilityAction,
  type MobilityState,
  type Visitor,
  visitorInventory,
} from "./possessions.js";
import { observedMove } from "./scene.js";

/** Whoever does an act of lifting, with what only the owner of their command knows of them. */
export type Lifter = Pick<Visitor, "roles" | "senses"> & {
  readonly person: Holder;
  readonly spaceId: SpaceId;
};

/** The roles of each visitor's membership, by `visitorKey`: a thing may be kept from a role. */
export type VisitorRoles = Readonly<Record<string, readonly string[]>>;

const refuse = <Code extends string>(code: Code, reason: string) =>
  ({ ok: false, code, reason }) as const;

const accepted = (events: readonly PersonEventData[]) => ({ ok: true, events }) as const;

const thingIn = ({ entities }: Pick<WorldState, "entities">, id: string) =>
  entities.find(({ objectId }) => objectId === id);

/** What to call someone else who lifts: a character by name, and a visitor by nothing they said. */
const called = (policy: InstalledMap, person: Holder) =>
  person.kind === "character" ? personName(policy, person.objectId) : "Whoever lifts with you";

/** What someone holds in their own hands. */
const heldIn = ({ possessions }: MobilityState, person: Holder) =>
  person.kind === "character"
    ? heldByCharacter(possessions, person.objectId)
    : visitorInventory(possessions, person.personaId);

/** Judge the body that actually commits the hands, including its share of a lift. */
export function wayHelperDenial(
  policy: InstalledMap,
  current: MobilityState,
  { helper, help, spaceId }: WaySupport,
) {
  const { state } = current;
  if (helper.kind === "persona") policy = playerMap(policy, state, helper);
  let kind = VISITOR_BODY_KIND;
  if (helper.kind === "character") {
    const id = helper.objectId;
    const character = thingIn(state, id)!;
    const manner = mannerOf(policy, id);
    const ask = help === "hold-open" ? "hold" : help;
    const who = personName(policy, id);
    if (manner?.declines?.help.includes(ask)) return refuse("declined", manner.declines.line);
    if (!manner?.heeds?.includes(ask))
      return refuse("declined", who + " will not do that when asked.");
    const promised = promisedDenial(policy, state, id);
    if (promised) return refuse("declined", promised);
    if (busyWith(character) || character.useCondition?.lead || character.containment?.containerId)
      return refuse("declined", who + " is not free to.");
    kind = bodyKind(character);
  }
  const shared = borneBy(state, helper, spaceId);
  if (shared) return refuse("cannot-help", "The helper is already carrying something with others.");
  const why = helperDenial(
    policy,
    state,
    bodyOf(policy, kind),
    heldIn(current, helper),
    help === "leg-up" ? "leg-up" : "steady",
    undefined,
    [],
    handsOnWays(state, helper),
  );
  if (why)
    return refuse(
      "cannot-help",
      (helper.kind === "character" ? personName(policy, helper.objectId) : "The helper") +
        " " +
        why +
        ".",
    );
  return undefined;
}

/** The map without whose things are whose, which is asked of all who lift at once (`withheld`). */
const unowned = ({ consent: _whose, ...policy }: InstalledMap): InstalledMap => policy;

/**
 * Why these may not take the thing between them: it, or something in it, is another's, who has not
 * said yes to them all. One of them owning it is a yes.
 */
function withheld(
  policy: InstalledMap,
  state: WorldState,
  { person, spaceId, senses }: Lifter,
  objectId: ObjectId,
  together: readonly Holder[],
) {
  const personaId =
    person.kind === "persona" ? person.personaId : (person.objectId as string as WorldPersonaId);
  const taker = { personaId, spaceId, together, senses };
  return consentDenial(policy, state, taker, withInside(state, objectId));
}

/** Judges `action` as done by this one of a thing's bearers, whose share of it is theirs to bear. */
function judge(
  policy: InstalledMap,
  current: MobilityState,
  { person, spaceId, roles, senses }: Lifter,
  objectId: ObjectId,
  action: MobilityAction,
  alongside: readonly ObjectId[] = [],
) {
  const visitor = {
    ...{ spaceId, roles, presentPersonas: [], shared: [objectId], alongside },
    senses,
  };
  const map = unowned(policy);
  if (person.kind === "persona")
    return decideVisitorMobility(
      playerMap(map, current.state, person),
      current,
      { ...visitor, personaId: person.personaId },
      action,
    );
  const character = thingIn(current.state, person.objectId)!;
  const { self, theirs } = actingAs(current, person.objectId);
  return decideVisitorMobility(
    map,
    theirs,
    { ...visitor, personaId: self, asked: { by: self, body: bodyKind(character) } },
    action,
  );
}

/** The lift someone has agreed to or bears, if any: nobody is in two at once. */
const liftOf = (state: WorldState, person: Holder): Lift | undefined =>
  openLifts(state).find(({ bearers }) => bearers.some((one) => sameHolder(one, person)));

/** Each bearer must be allowed to take the load from where it is at the time of the act. */
function taking(state: WorldState, objectId: ObjectId): MobilityAction {
  const containerId = findEntity(state.entities, objectId)?.containment?.containerId;
  return containerId
    ? { kind: "removeFromContainer", objectId, containerId }
    : { kind: "pickup", objectId };
}

/** Why someone cannot lift their share of a thing now, in words to them. */
function unable(policy: InstalledMap, current: MobilityState, lifter: Lifter, objectId: ObjectId) {
  const { state } = current;
  const other = liftOf(state, lifter.person);
  if (other !== undefined && other.objectId !== objectId)
    return refuse(
      "already-lifting",
      `You are lifting ${thingName(policy, other.objectId)} with others. Let go of that first.`,
    );
  // Sent or promised elsewhere, a character would walk away from it.
  const promised =
    lifter.person.kind === "character" && promisedDenial(policy, state, lifter.person.objectId);
  if (promised) return refuse("declined", promised);
  const share = judge(policy, current, lifter, objectId, taking(state, objectId));
  if (!share.ok) return refuse(share.code, share.reason);
  return tiredDenial(policy, state, lifter.person);
}

const lifterOf = (person: Holder, spaceId: SpaceId, senses: Lifter["senses"]): Lifter => ({
  person,
  spaceId,
  roles: [],
  senses,
});

/** Recheck a shown load along the same path without recording discoveries for the helper. */
function knowing(
  state: WorldState,
  person: Holder,
  { spaceId, senses }: Lifter,
  objectId: ObjectId,
): Lifter & Required<Pick<Lifter, "senses">> {
  const shown = new Set([objectId]);
  for (const id of shown) {
    const parent = findEntity(state.entities, id)?.containment?.containerId;
    if (parent) shown.add(parent);
  }
  const personaId =
    person.kind === "persona" ? person.personaId : (person.objectId as string as WorldPersonaId);
  return {
    ...lifterOf(person, spaceId, senses),
    senses: {
      burning: senses.burning,
      crossings: [],
      discoveries: Array.from(shown, (objectId) => ({
        kind: "discovered" as const,
        personaId,
        objectId,
      })),
    },
  };
}

/**
 * Whether someone who agreed before can still lift. A visitor's agreement is their persona's, so it
 * stands while any visitor with that persona who is still here may lift the thing by their own roles.
 */
function stillAble(
  policy: InstalledMap,
  current: MobilityState,
  other: Holder,
  lifter: Lifter,
  objectId: ObjectId,
  rolesOf: VisitorRoles | undefined,
) {
  const able = (roles: readonly string[]) =>
    !unable(
      policy,
      current,
      { ...knowing(current.state, other, lifter, objectId), roles },
      objectId,
    );
  if (other.kind === "character" || rolesOf === undefined) return able([]);
  return bodiesIn(current.state, other, lifter.spaceId).some((body) => {
    const roles = rolesOf[visitorKey(body)];
    return roles !== undefined && able(roles);
  });
}

/** The answer of the last who agrees: with them there are as many as it takes, and up it goes. */
function agreeing(
  policy: InstalledMap,
  current: MobilityState,
  lift: Pick<Lift, "objectId" | "people" | "bearers">,
  lifter: Lifter,
  rolesOf: VisitorRoles | undefined,
  /** Whoever asks in this same act, who was just judged by their own roles. */
  asker?: Holder,
) {
  const { objectId, people } = lift;
  const { person } = lifter;
  const answered: PersonEventData = {
    type: "lift.answered",
    payload: { objectId, person, agreed: true, others: lift.bearers },
  };
  const bearers = [...lift.bearers, person];
  if (bearers.length < people) return accepted([answered]);
  // Whose it is, and who has their yes, is as it is now that it goes up.
  const theirs = withheld(policy, current.state, lifter, objectId, bearers);
  if (theirs) return theirs;
  // Those who agreed before may have filled their hands, worn themselves out, or left it to another
  // visitor with their persona, since.
  for (const other of lift.bearers)
    if (
      !(asker && sameHolder(other, asker)) &&
      !stillAble(policy, current, other, lifter, objectId, rolesOf)
    )
      return refuse(
        "not-ready",
        `${called(policy, other)} cannot lift ${thingName(policy, objectId)} as they are now.`,
      );
  return accepted([
    answered,
    { type: "lift.raised", payload: { objectId, bearers } },
    ...bearers.flatMap((one) => workDone(policy, current.state, one)),
  ]);
}

function liftHelperDenial(
  policy: InstalledMap,
  current: MobilityState,
  person: Holder,
  objectId: ObjectId,
) {
  if (liftOf(current.state, person))
    return refuse("cannot-help", "The helper is already lifting something with others.");
  if (person.kind === "persona") policy = playerMap(policy, current.state, person);
  const kind =
    person.kind === "character"
      ? bodyKind(thingIn(current.state, person.objectId)!)
      : VISITOR_BODY_KIND;
  const why = helperDenial(
    policy,
    current.state,
    bodyOf(policy, kind),
    heldIn(current, person),
    "lift",
    objectId,
    [],
    handsOnWays(current.state, person),
  );
  if (why) return refuse("cannot-help", "The helper " + why + ".");
  return undefined;
}

/** A character's own answer when asked to lift: its manner says whether it does such things. */
function characterDeclines(
  policy: InstalledMap,
  current: MobilityState,
  character: WorldEntity,
  /** The character, as it knows the thing it is asked to lift. */
  lifter: Lifter,
  objectId: ObjectId,
) {
  const { objectId: id } = character;
  const who = personName(policy, id);
  const declined = (reason: string) => refuse("declined", reason);
  const line = mannerOf(policy, id)?.declines;
  if (line?.help.includes("lift")) return declined(line.line);
  if (!mannerOf(policy, id)?.heeds?.includes("lift"))
    return declined(`${who} will not do that when asked.`);
  const promised = promisedDenial(policy, current.state, id);
  if (promised) return declined(promised);
  const busy = busyWith(character);
  if (busy) return declined(`${who} is ${busy}, and will not do that now.`);
  if (character.useCondition?.lead || character.containment?.containerId)
    return declined(`${who} is not free to.`);
  const capacity = liftHelperDenial(policy, current, lifter.person, objectId);
  if (capacity) return capacity;
  const denied = unable(policy, current, lifter, objectId);
  if (denied === undefined) return undefined;
  return declined(
    denied.code === "tired"
      ? `${who} is too tired for that.`
      : denied.code === "already-lifting"
        ? `${who} is lifting something with others.`
        : `${who} cannot lift that.`,
  );
}

/**
 * Asking one more person to lift a thing. Whoever asks is in it from then on; a character answers at
 * once, by its manner and its body, and a visitor when they will.
 */
export function decideLiftAsk(
  policy: InstalledMap,
  current: MobilityState,
  lifter: Lifter,
  objectId: ObjectId,
  person: Holder,
  /** Of the visitors who agreed before; undefined only for an offer, which the act judges again. */
  rolesOf: VisitorRoles | undefined,
) {
  current = { ...current, state: replacingRequest(current.state, lifter.person, person) };
  const { state } = current;
  const { person: by, spaceId, roles } = lifter;
  if (sameHolder(by, person)) return refuse("same-person", "Choose someone else to lift with.");
  // A player can move a departure drop with help, but a character cannot start the lift.
  if (by.kind === "character" && findEntity(state.entities, objectId)?.leftOnDeparture)
    return refuse("wrong-placement", "That object is not available at that location.");
  const open = openLifts(state).find((lift) => lift.objectId === objectId);
  const theirs = open?.bearers.some((one) => sameHolder(one, by));
  if (open?.up)
    return theirs
      ? refuse("already-lifting", "You are lifting that already.")
      : refuse("unavailable", "Others are carrying that.");
  if (open && !theirs)
    return refuse(
      "already-asked",
      "Others are about to lift that. If they asked you, you could agree.",
    );
  const asker = theirs
    ? { ...lifter, ...knowing(current.state, by, lifter, objectId), roles }
    : lifter;
  const denied = unable(policy, current, asker, objectId);
  if (denied) return denied;
  const people = peopleToLift(policy, objectId);
  const size = visitorFact(policy, objectId, "size");
  if (
    people < 2 ||
    (visitorFact(policy, objectId, "people") === undefined &&
      size !== "two-person" &&
      aloneLifts(policy, current, asker, objectId))
  )
    return refuse("one-is-enough", "You could lift that alone.");
  if (!standsIn(state, person, spaceId))
    return refuse(
      "not-present",
      `${person.kind === "character" ? personName(policy, person.objectId) : "That person"} is not here.`,
    );
  const bearers = open?.bearers ?? [by];
  const waiting = open?.asked ?? [];
  if ([...bearers, ...waiting].some((one) => sameHolder(one, person)))
    return refuse("already-asked", "They have been asked already.");
  if (bearers.length + waiting.length >= people)
    return refuse("enough-asked", "As many have been asked as it takes. Wait for their answers.");
  const together = [...bearers, ...waiting, person];
  const kept =
    together.length === people ? withheld(policy, state, asker, objectId, together) : undefined;
  if (kept) return kept;
  if (person.kind === "persona") {
    const why = liftHelperDenial(policy, current, person, objectId);
    if (why) return why;
  }
  const asked: PersonEventData = {
    type: "lift.asked",
    payload: { objectId, people, by, person, ...(open === undefined && { anew: true as const }) },
  };
  if (person.kind === "persona") return accepted([asked]);
  const character = thingIn(state, person.objectId)!;
  const shown = knowing(current.state, person, lifter, objectId);
  const declined = characterDeclines(policy, current, character, shown, objectId);
  if (declined) return declined;
  const agreed = agreeing(policy, current, { objectId, people, bearers }, shown, rolesOf, by);
  return agreed.ok ? accepted([asked, ...agreed.events]) : agreed;
}

/** Whether one person lifts the thing with nobody's help. */
function aloneLifts(
  policy: InstalledMap,
  current: MobilityState,
  { person, spaceId, roles, senses }: Lifter,
  objectId: ObjectId,
): boolean {
  const { self, theirs } =
    person.kind === "character"
      ? actingAs(current, person.objectId)
      : { self: person.personaId, theirs: current };
  const character =
    person.kind === "character" ? thingIn(current.state, person.objectId) : undefined;
  return decideVisitorMobility(
    unowned(person.kind === "persona" ? playerMap(policy, current.state, person) : policy),
    theirs,
    {
      spaceId,
      roles,
      presentPersonas: [],
      personaId: self,
      ...(character && { asked: { by: self, body: bodyKind(character) } }),
      senses,
    },
    taking(current.state, objectId),
  ).ok;
}

/** The lift of `objectId` that `by` asked this person to join, if it is still open. */
const askedOf = (state: WorldState, person: Holder, objectId: ObjectId, by: Holder) =>
  openLifts(state).find(
    (lift) =>
      lift.objectId === objectId &&
      lift.asked.some((one) => sameHolder(one, person)) &&
      sameHolder(invitation(lift, person)?.by ?? lift.bearers[0]!, by),
  );

/** A reply operand scoped to the asker and the invited player. */
export const PENDING_LIFT = "pending-lift";
export function pendingLift(lift: Lift, helper: Holder) {
  const ask = invitation(lift, helper);
  return ask ? PENDING_LIFT + "-" + ask.revision : PENDING_LIFT;
}

/** Agreeing to a lift one was asked to join. */
export function decideLiftAccept(
  policy: InstalledMap,
  current: MobilityState,
  lifter: Lifter,
  objectId: ObjectId,
  by: Holder,
  /** Of the visitors who agreed before. */
  rolesOf: VisitorRoles,
  reply?: typeof PENDING_LIFT,
) {
  const lift = askedOf(current.state, lifter.person, objectId, by);
  if (lift === undefined) return refuse("not-asked", "They are not asking you to lift that now.");
  // A named reply still requires discovery. An unnamed invitation guides the helper by touch.
  const helper =
    reply === PENDING_LIFT
      ? { ...lifter, senses: knowing(current.state, lifter.person, lifter, objectId).senses }
      : lifter;
  const denied = unable(policy, current, helper, objectId);
  return denied ?? agreeing(policy, current, lift, helper, rolesOf);
}

/** Saying no to a lift one was asked to join. */
export function decideLiftDecline(
  state: WorldState,
  person: Holder,
  objectId: ObjectId,
  by: Holder,
) {
  const lift = askedOf(state, person, objectId, by);
  return lift === undefined
    ? refuse("not-asked", "They are not asking you to lift that now.")
    : accepted([
        {
          type: "lift.answered",
          payload: { objectId, person, agreed: false, others: lift.bearers },
        },
      ]);
}

/** Letting go: what is borne is set down for all of them, and what was only agreed to is off for one. */
export function decideLetGo(
  state: WorldState,
  { person, spaceId }: Pick<Lifter, "person" | "spaceId">,
) {
  const lift = liftOf(state, person);
  // Another visitor with their persona may be lifting something elsewhere.
  if (lift === undefined || thingIn(state, lift.objectId)?.spaceId !== spaceId)
    return refuse("not-together", "You are not lifting anything with anyone.");
  const { objectId, bearers, up } = lift;
  return accepted([
    up
      ? { type: "lift.set-down", payload: { objectId, bearers, by: person } }
      : {
          type: "lift.answered",
          payload: {
            objectId,
            person,
            agreed: false,
            others: bearers.filter((one) => !sameHolder(one, person)),
          },
        },
  ]);
}

/** The visitors with `person`'s persona in a room, all of whom go with what the persona bears. */
const bodiesIn = ({ visitors = [] }: WorldState, person: Holder, spaceId: SpaceId) =>
  visitors.filter(
    (body): body is VisitorBody =>
      person.kind === "persona" && body.personaId === person.personaId && body.spaceId === spaceId,
  );

/**
 * Taking what several bear through a way: any of them may lead, and all go with it or nobody does.
 * Each is judged by their own body, with their share of it and what they hold besides, and each
 * visitor by their own ways and roles: nobody is taken where they could not go themselves. `policy` is
 * the installed map, on which each visitor's own ways are laid here.
 */
export function decideLiftCarried(
  policy: InstalledMap,
  current: MobilityState,
  lifter: Lifter,
  crossing: {
    readonly spaceId: SpaceId;
    readonly frameId: SpatialFrameId;
    readonly exit: string;
  },
  /** Of every visitor who goes; one not among them may not go. */
  rolesOf: VisitorRoles,
) {
  const { state, possessions } = current;
  const { person: by, spaceId: from } = lifter;
  const lift = borneBy(state, by, from);
  if (lift === undefined)
    return refuse("not-together", "You are not lifting anything with anyone.");
  const { objectId, bearers } = lift;
  const frame = state.spatialFrames.find(({ frameId }) => frameId === crossing.frameId);
  const mapOf = (person: Holder) =>
    person.kind === "persona"
      ? commonsVisitorMap(
          playerMap(policy, state, person),
          state.commons,
          person.personaId,
          state.simulationTime,
          from,
        )
      : policy;
  const wayOn = (map: InstalledMap) =>
    map.spaces.find(({ id }) => id === from)?.exits.find(({ name }) => name === crossing.exit);
  const led = mapOf(by);
  const exit = wayOn(led);
  if (frame === undefined || exit === undefined)
    return refuse("no-exit", "There is no such exit here.");
  if (passageHeld(led, state, from, exit.name))
    return refuse(
      "fastened",
      by.kind === "persona"
        ? heldWords(led, from, exit.name, {
            personaId: by.personaId,
            senses: lifter.senses,
            state,
            possessions,
          })
        : "That way is held shut.",
    );
  const along = new Set<ObjectId>();
  for (const person of bearers) {
    const own = sameHolder(person, by);
    const who = called(policy, person);
    if (person.kind === "character") {
      const character = thingIn(state, person.objectId)!;
      const stays =
        character.useCondition?.lead !== undefined || staysInRoom(policy, character)
          ? `${who} will not leave this room.`
          : climbDenial(policy, character, exit);
      if (stays) return refuse("will-not-climb", stays);
    }
    const map = person.kind === "persona" ? mapOf(person) : led;
    const denied = exitDenial(state, from, wayOn(map) ?? exit, heldIn(current, person), {
      person,
      policy: map,
      crossing: bearers,
      ...(!own && { who }),
    });
    if (denied) return refuse(denied.code, denied.reason);
    const roles = [...(own ? lifter.roles : [])];
    if (person.kind === "persona") {
      const known = bodiesIn(state, person, from).map((body) => rolesOf[visitorKey(body)]);
      // The same way may lead one of them elsewhere, or be shut to them.
      const open = map.spaces.find(({ id }) => id === crossing.spaceId);
      if (
        wayOn(map)?.to !== crossing.spaceId ||
        open === undefined ||
        open.denyEntry !== undefined ||
        known.some((each) => each === undefined)
      )
        return refuse("entry-denied", `${own ? "You" : who} may not go that way.`);
      roles.push(...known.flatMap((each) => each ?? []));
    }
    // What is borne counts as in the leader's hands, so what holds it here is asked once.
    const holding = own ? [...possessions, { objectId, holder: by }] : possessions;
    const others = bearers.filter((one) => one !== person).flatMap((one) => heldIn(current, one));
    const judged = judge(
      map,
      { state, possessions: holding },
      {
        ...(own
          ? lifter
          : lifterOf(person, from, {
              burning: lifter.senses.burning,
              discoveries: [],
              crossings: [],
            })),
        roles,
      },
      objectId,
      { kind: "crossSpace", ...crossing },
      others,
    );
    if (!judged.ok)
      return refuse(
        judged.code,
        own
          ? judged.reason
          : `${who} cannot take ${exit.name} with ${thingName(policy, objectId)}.`,
      );
    for (const id of judged.objectIds) along.add(id);
  }
  along.delete(objectId);
  for (const person of bearers) if (person.kind === "character") along.delete(person.objectId);
  const pose = { frameId: frame.frameId, frameVersion: frame.version, coordinates: frame.origin };
  const carried: Extract<PersonEventData, { type: "lift.carried" }> = {
    type: "lift.carried",
    payload: {
      objectId,
      bearers,
      by,
      ...walkMarks(
        led,
        state,
        { kind: "moved", fromSpaceId: from, spaceId: crossing.spaceId, exit: exit.name },
        by.kind === "character" ? bodyKind(thingIn(state, by.objectId)!) : VISITOR_BODY_KIND,
        [objectId, ...heldIn(current, by)],
      ),
      fromSpaceId: from,
      spaceId: crossing.spaceId,
      exit: exit.name,
      pose,
      ...(along.size > 0 && { along: [...along].sort() }),
    },
  };
  const travelers = bearers.flatMap((person) =>
    person.kind === "persona" ? bodiesIn(state, person, from) : [],
  );
  if (travelers.length) {
    const after = afterSharedCarry(state, carried.payload);
    const views = Object.fromEntries(
      travelers.map((body) => [
        visitorKey(body),
        observedMove(policy, body, state, after, from, crossing.spaceId, "from-body"),
      ]),
    );
    return {
      ok: true,
      events: [{ ...carried, payload: { ...carried.payload, views } }] as const,
    } as const;
  }
  return { ok: true, events: [carried] as const } as const;
}

/** An errand or another request must not interrupt agreed help. */
export function bearingDenial(policy: InstalledMap, state: WorldState, character: ObjectId) {
  if (liftOf(state, characterHolder(character)))
    return `${personName(policy, character)} is lifting something with others.`;
  return helpingResidents(state).has(character)
    ? `${personName(policy, character)} is already helping someone.`
    : undefined;
}

/** Whoever `id` names in the room `spaceId`: a character there, or else a visitor by their persona. */
export function personNamed(
  state: Pick<WorldState, "entities" | "visitors">,
  id: string,
): Holder | undefined {
  const entity = thingIn(state, id);
  if (isCharacter(entity)) return characterHolder(entity.objectId);
  const body = state.visitors?.find(({ personaId }) => personaId === id);
  if (body === undefined) return undefined;
  const person: Holder = { kind: "persona", personaId: body.personaId };
  return personIn(state, person) && person;
}

/**
 * The ends of the talks of those who leave a room with what they bear, but for two who go together:
 * a visitor who goes ends theirs, and a character is told of as having `reason`.
 */
export function exchangesLeft(
  state: Pick<WorldState, "exchanges" | "simulationTime">,
  bearers: readonly Holder[],
  moving: ReadonlySet<string>,
  reason: string,
): readonly Extract<CharacterEventData, { type: "exchange.ended" }>[] {
  const goes = (personaId: string) =>
    bearers.some((one) => one.kind === "persona" && one.personaId === personaId);
  return openExchanges(state).flatMap(({ actorId, personaId }) => {
    if (moving.has(actorId) === goes(personaId)) return [];
    const by = goes(personaId)
      ? ({ by: "player" } as const)
      : ({ by: "character", reason } as const);
    return [{ type: "exchange.ended" as const, payload: { actorId, personaId, ...by } }];
  });
}
