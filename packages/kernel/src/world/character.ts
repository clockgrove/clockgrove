import { decodeOpaqueId, type ObjectId, type SpatialFrameId } from "@clockgrove/contracts";
import {
  borneBy,
  type CharacterEventData,
  carriedAlong,
  characterHolder,
  entityIsActive,
  exchangesBrokenOff,
  hasCharacter,
  heldWays,
  isCharacter,
  isCharacterText,
  orderCarriedBy,
  type PersonEventData,
  pendingTaskOf,
  type WorldEntity,
  type WorldState,
  waitingToReturn,
  withContents,
} from "@clockgrove/domain";
import { arrivalEvidence } from "../cognition/traces.js";
import { invalid, type RegistrationResult } from "../execute/refusal.js";
import type { HandlerOutput } from "../execute/registry.js";
import { WORLD_OWNER } from "../reducers/world.js";
import { gestureScope, goingScope, presentScope, type Scope, togetherScope } from "../scopes.js";
import { wayHelpDenial } from "../together.js";
import { sensesOf, visitorsOf } from "../visitor/bodies.js";
import { passageHeld, spokenFastenings } from "../visitor/fastenings.js";
import { decideTeaching } from "../visitor/know-how.js";
import {
  decideLetGo,
  decideLiftAsk,
  decideLiftCarried,
  exchangesLeft,
  personNamed,
} from "../visitor/lifts.js";
import { visitorDark } from "../visitor/light.js";
import type { VisitorMap } from "../visitor/map.js";
import { withOwners } from "../visitor/owning.js";
import { residentUses } from "../visitor/witnesses.js";
import type { WorldCheckRegistry, WorldPrecondition } from "./checks.js";
import type { WorldCommandRegistry, WorldContext, WorldHandlerExtra } from "./input.js";
import { endDwells, findThing, goesAsOne, refuse, settleLeaving } from "./leaving.js";
import { sharedWorld } from "./ownership.js";
import { departTo } from "./places.js";
import { immediateCommandResult, physicalEmitter } from "./results.js";

/** An installed room a character can walk into: the frame it is laid out on and its open ways out. */
export interface CharacterRoom {
  readonly id: string;
  readonly frameId: string;
  readonly exits: readonly string[];
}

/**
 * The rooms of a visitor policy as characters walk between them: a visitor's own ways, without the
 * rooms closed to everyone and the ways that take two (a leg up, someone to steady them).
 */
export function characterRooms(
  policy: Pick<VisitorMap, "spaces" | "fastenings">,
  installed: readonly { readonly id: string; readonly frame: { readonly frameId: string } }[],
  state?: WorldState,
): readonly CharacterRoom[] {
  const { spaces } = policy;
  const frames = new Map(installed.map(({ id, frame }) => [id, frame.frameId]));
  const open = spaces.filter(({ id, denyEntry }) => denyEntry === undefined && frames.has(id));
  const ids = new Set(open.map(({ id }) => id));
  return open.map(({ id, exits }) => ({
    id,
    frameId: frames.get(id)!,
    exits: exits
      .filter(
        (exit) =>
          (!state || !passageHeld(policy, state, id, exit.name)) &&
          ids.has(exit.to) &&
          !wayHelpDenial(exit),
      )
      .map(({ to }) => to),
  }));
}

/** Each act and its payload fields: what a rule may have a character do ([characters](../../docs/characters.md)). */
const CHARACTER_ACTS = {
  "character.turn": ["towardId"],
  "character.call": ["text"],
  "character.go": ["toSpaceId", "reason"],
  "character.teach": ["knowHow", "toId"],
  "character.lift": ["objectId", "personId"],
  "character.let-go": [],
} as const;
export type CharacterCommandType = keyof typeof CHARACTER_ACTS;
export const CHARACTER_COMMAND_TYPES = Object.freeze(
  Object.keys(CHARACTER_ACTS) as CharacterCommandType[],
);

/** The events each act may journal. */
export const CHARACTER_COMMAND_EVENTS: Readonly<Record<CharacterCommandType, readonly string[]>> =
  Object.freeze({
    "character.turn": ["character.turned"],
    "character.call": ["character.called", "fastenings.opened"],
    "character.go": [
      "movement.interrupted",
      "needs.changed",
      "wellbeing.integrated",
      "exchange.ended",
      "character.left",
      "character.arrived",
      "resource.weather-integrated",
      "growth.integrated",
      "place.departed",
      "lift.carried",
    ],
    "character.teach": ["person.learned"],
    "character.lift": ["lift.asked", "lift.answered", "lift.raised", "person.worked"],
    "character.let-go": ["lift.answered", "lift.set-down", "way.released", "resident.dropped"],
  });

export function isCharacterCommand(type: string): type is CharacterCommandType {
  return Object.hasOwn(CHARACTER_ACTS, type);
}

function validatePayload(type: CharacterCommandType, payload: unknown): void {
  const keys: readonly string[] = CHARACTER_ACTS[type];
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) invalid("payload");
  const fields = payload as Record<string, unknown>;
  if (fields.schemaVersion !== 1) invalid("payload.schemaVersion");
  if (Object.keys(fields).some((key) => key !== "schemaVersion" && !keys.includes(key)))
    invalid("payload");
  for (const key of keys) if (!isCharacterText(fields[key])) invalid(`payload.${key}`);
}

/** The acting character, alive and free to act: nothing carries it. */
export function actingCharacter(state: WorldState, actorId: string | undefined): WorldEntity {
  const actor = findThing(state, actorId ?? "");
  if (!isCharacter(actor) || actor.containment?.containerId !== undefined)
    return refuse("input.attribution");
  return actor;
}

/** What a character's own rule has it do with others, by the rules visitors are held to. */
function runTogether(
  context: WorldContext,
  { objectId, spaceId }: WorldEntity,
): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, input } = context;
  if (input.people === undefined) return refuse("payload");
  const { possessions } = input.people;
  const { ownership } = input.pack.pack.policy;
  const policy = withOwners(input.people.policy, ownership, sharedWorld(state));
  const person = characterHolder(objectId);
  const canShow = () =>
    !visitorDark(policy, spaceId, state, sensesOf(visitorsOf(state), undefined));
  const payload = context.payload as Record<string, string>;
  const { type } = context.command as { readonly type: string };
  let decided:
    | { readonly ok: true; readonly events: readonly PersonEventData[] }
    | { readonly ok: false; readonly code: string };
  if (type === "character.let-go") {
    const exits = heldWays(state, objectId, spaceId).map((one) => one.exit);
    if (exits.length) {
      const lit = canShow();
      const withoutSight = state.entities
        .filter(
          (one) =>
            one.spaceId === spaceId && isCharacter(one) && !residentUses(policy, one, "sight"),
        )
        .map((one) => one.objectId)
        .sort();
      decided = {
        ok: true,
        events: [
          {
            type: "way.released",
            payload: {
              objectId,
              spaceId,
              exits,
              lit,
              ...(withoutSight.length && { withoutSight }),
            },
          },
        ],
      };
    } else decided = decideLetGo(state, { person, spaceId });
  } else {
    const path = type === "character.teach" ? "toId" : "personId";
    const other = personNamed(state, payload[path]!);
    if (other === undefined) return refuse(`payload.${path}`);
    decided =
      type === "character.teach"
        ? decideTeaching(policy, state, { person, spaceId, canShow }, payload.knowHow!, other)
        : decideLiftAsk(
            policy,
            { state, possessions },
            { person, spaceId, roles: [], senses: sensesOf(visitorsOf(state), undefined) },
            decodeOpaqueId(payload.objectId, "ObjectId"),
            other,
            input.people.roles ?? {},
          );
  }
  if (!decided.ok)
    return decided.code === "not-yours"
      ? refuse("payload.objectId", "ownership.consent@1")
      : refuse("payload");
  decided.events.forEach(physicalEmitter(context) as (event: PersonEventData) => void);
  return immediateCommandResult(context);
}

/** How a character takes what it bears with others to another room; refused when one of them cannot. */
function carryingTo(
  { state, input }: WorldContext,
  { objectId, spaceId }: WorldEntity,
  toSpaceId: string,
  frameId: SpatialFrameId,
) {
  if (input.people === undefined) return refuse("payload.toSpaceId");
  const { policy, possessions } = input.people;
  const exits = policy.spaces.find(({ id }) => id === spaceId)?.exits ?? [];
  for (const exit of exits) {
    if (exit.to !== toSpaceId || wayHelpDenial(exit)) continue;
    const decided = decideLiftCarried(
      policy,
      { state, possessions },
      {
        person: characterHolder(objectId),
        spaceId,
        roles: [],
        senses: sensesOf(visitorsOf(state), undefined),
      },
      { spaceId: decodeOpaqueId(toSpaceId, "SpaceId"), frameId, exit: exit.name },
      input.people.roles ?? {},
    );
    if (decided.ok) return decided.events[0];
  }
  return refuse("payload.toSpaceId");
}

function runCharacterAct(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, command, input } = context;
  const actor = actingCharacter(state, input.attribution.effectiveActorId);
  const holding = waitingToReturn(state, actor.objectId);
  if (holding) {
    if ((command.type as string) !== "character.let-go") return refuse("input.attribution");
    physicalEmitter(context)({
      type: "resident.dropped",
      payload: { actorId: actor.objectId, spaceId: actor.spaceId, objectId: holding.objectId },
    });
    return immediateCommandResult(context);
  }
  const { objectId } = actor;
  const emit = physicalEmitter(context) as (event: CharacterEventData) => void;
  const payload = context.payload as Record<string, string>;
  if ((command.type as string) === "character.turn") {
    const toward = findThing(state, payload.towardId!);
    if (!toward || toward === actor || !entityIsActive(toward) || toward.spaceId !== actor.spaceId)
      return refuse("payload.towardId");
    emit({ type: "character.turned", payload: { objectId, towardId: toward.objectId } });
    return immediateCommandResult(context);
  }
  if ((command.type as string) === "character.call") {
    const text = payload.text!;
    emit({
      type: "character.called",
      payload: { objectId, text, ...(input.warned && { warned: input.warned }) },
    });
    const opening =
      input.passages &&
      spokenFastenings(input.passages, state, actor.spaceId, { kind: "say", text });
    if (opening) physicalEmitter(context)(opening);
    return immediateCommandResult(context);
  }
  if ((command.type as string) !== "character.go") return runTogether(context, actor);
  if (input.attending?.has(objectId)) return refuse("input.attribution");
  const { toSpaceId, reason } = payload as { toSpaceId: string; reason: string };
  const rooms = input.rooms ?? [];
  const room = rooms.find(({ id }) => id === toSpaceId);
  const frame = state.spatialFrames.find(({ frameId }) => frameId === room?.frameId);
  const elsewhere = input.otherRooms?.find(({ spaceId }) => spaceId === toSpaceId);
  if (
    room === undefined ||
    (frame === undefined && elsewhere === undefined) ||
    rooms.find(({ id }) => id === actor.spaceId)?.exits.includes(toSpaceId) !== true
  )
    return refuse("payload.toSpaceId");
  // On a lead, on an errand or bound by a promise to go, it goes nowhere of its own accord.
  if (
    actor.useCondition?.lead !== undefined ||
    orderCarriedBy(state, objectId) !== undefined ||
    pendingTaskOf(state, objectId) !== undefined
  )
    return refuse("input.attribution");
  // What it bears with others stays in this place, and so does it while it bears that (`heldInPlace`).
  if (frame === undefined)
    return departTo(context, { objectId, along: input.along ?? [], room: elsewhere!, reason });
  const lift =
    borneBy(state, characterHolder(objectId)) &&
    carryingTo(context, actor, toSpaceId, frame.frameId);
  const along = lift ? carriedAlong(lift.payload) : (input.along ?? []);
  const moving = withContents(state.entities, [objectId, ...along]);
  if (!goesAsOne(state, moving)) return refuse("payload.toSpaceId");
  const changes = settleLeaving(
    context,
    moving,
    lift
      ? exchangesLeft(state, lift.payload.bearers, moving, reason)
      : exchangesBrokenOff(state, moving, { objectId, reason }),
  );
  const spaceId = decodeOpaqueId(toSpaceId, "SpaceId");
  const arrived: CharacterEventData = {
    type: "character.arrived",
    payload: {
      objectId,
      fromSpaceId: actor.spaceId,
      ...(input.answeredCall && { answeredCall: input.answeredCall }),
      ...arrivalEvidence(state, input.people, actor, spaceId, input.residentExit),
      spaceId,
      pose: { frameId: frame.frameId, frameVersion: frame.version, coordinates: frame.origin },
      ...(along.length > 0 && { along }),
    },
  };
  if (lift) physicalEmitter(context)(lift);
  else {
    emit({ type: "character.left", payload: { objectId, toSpaceId: spaceId, reason } });
    emit(arrived);
  }
  endDwells(context, changes, moving, arrived.type);
  return immediateCommandResult(context, changes);
}

const scopes: Readonly<Partial<Record<CharacterCommandType, Scope>>> = {
  "character.call": (payload, input) =>
    input.passages?.fastenings?.some((item) => item.word && "entityId" in item.on)
      ? presentScope(payload, input)
      : gestureScope(payload, input),
  "character.go": goingScope,
  "character.teach": togetherScope,
  "character.lift": togetherScope,
  "character.let-go": togetherScope,
};

/** The acts of characters, and the reach of a character at a door. */
export function registerCharacterCommands(
  commands: WorldCommandRegistry,
  preconditions: WorldCheckRegistry<WorldPrecondition>,
): RegistrationResult {
  for (const type of CHARACTER_COMMAND_TYPES) {
    const registered = commands.register({
      type,
      version: 1,
      owner: WORLD_OWNER,
      expectedRevision: "required",
      scope: scopes[type] ?? gestureScope,
      validatePayload: (payload) => validatePayload(type, payload),
      handler: runCharacterAct,
    });
    if (!registered.ok) return registered;
  }
  return preconditions.register({
    name: "character.at-door",
    version: 1,
    commands: ["portal.open", "portal.close"],
    check: ({ state, input, payload }) => {
      const actor = findThing(state, input.attribution.effectiveActorId ?? "");
      if (actor === undefined || !hasCharacter(actor)) return undefined;
      if (!isCharacter(actor)) return "input.attribution";
      const door = findThing(state, (payload as { portalId: ObjectId }).portalId);
      return door !== undefined && door.spaceId !== actor.spaceId ? "payload.portalId" : undefined;
    },
  });
}
