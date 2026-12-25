import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import {
  type CharacterEventData,
  entityIsActive,
  hasCharacter,
  isCharacter,
  isCharacterText,
  pendingTaskOf,
  type WorldEntity,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
import { invalid, type RegistrationResult } from "../execute/refusal.js";
import type { HandlerOutput } from "../execute/registry.js";
import { WORLD_OWNER } from "../reducers/world.js";
import { gestureScope, goingScope } from "../scopes.js";
import type { VisitorMap } from "../visitor/map.js";
import type { WorldCheckRegistry, WorldPrecondition } from "./checks.js";
import type { WorldCommandRegistry, WorldContext, WorldHandlerExtra } from "./input.js";
import { endDwells, findThing, goesAsOne, refuse, settleLeaving } from "./leaving.js";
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
  { spaces }: Pick<VisitorMap, "spaces">,
  installed: readonly { readonly id: string; readonly frame: { readonly frameId: string } }[],
): readonly CharacterRoom[] {
  const frames = new Map(installed.map(({ id, frame }) => [id, frame.frameId]));
  const open = spaces.filter(({ id, denyEntry }) => denyEntry === undefined && frames.has(id));
  const ids = new Set(open.map(({ id }) => id));
  return open.map(({ id, exits }) => ({
    id,
    frameId: frames.get(id)!,
    exits: exits
      .filter(({ to, way }) => ids.has(to) && !way?.high && !way?.steady)
      .map(({ to }) => to),
  }));
}

/** Each act and its payload fields: what a rule may have a character do ([characters](../../docs/characters.md)). */
const CHARACTER_ACTS = {
  "character.turn": ["towardId"],
  "character.call": ["text"],
  "character.go": ["toSpaceId", "reason"],
} as const;
export type CharacterCommandType = keyof typeof CHARACTER_ACTS;
export const CHARACTER_COMMAND_TYPES = Object.freeze(
  Object.keys(CHARACTER_ACTS) as CharacterCommandType[],
);

/** The events each act may journal. */
export const CHARACTER_COMMAND_EVENTS: Readonly<Record<CharacterCommandType, readonly string[]>> =
  Object.freeze({
    "character.turn": ["character.turned"],
    "character.call": ["character.called"],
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
    ],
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

function runCharacterAct(context: WorldContext): HandlerOutput<WorldState, WorldHandlerExtra> {
  const { state, command, input } = context;
  const actor = actingCharacter(state, input.attribution.effectiveActorId);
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
    emit({ type: "character.called", payload: { objectId, text: payload.text! } });
    return immediateCommandResult(context);
  }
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
  // On a lead, or bound by a promise to go, it goes nowhere of its own accord.
  if (actor.useCondition?.lead !== undefined || pendingTaskOf(state, objectId) !== undefined)
    return refuse("input.attribution");
  const along = input.along ?? [];
  if (frame === undefined) return departTo(context, { objectId, along, room: elsewhere!, reason });
  const moving = withContents(state.entities, [objectId, ...along]);
  if (!goesAsOne(state, moving)) return refuse("payload.toSpaceId");
  const changes = settleLeaving(context, moving, { objectId, reason });
  const spaceId = decodeOpaqueId(toSpaceId, "SpaceId");
  emit({ type: "character.left", payload: { objectId, toSpaceId: spaceId, reason } });
  emit({
    type: "character.arrived",
    payload: {
      objectId,
      fromSpaceId: actor.spaceId,
      spaceId,
      pose: { frameId: frame.frameId, frameVersion: frame.version, coordinates: frame.origin },
      ...(along.length > 0 && { along }),
    },
  });
  endDwells(context, changes, moving, "character.arrived");
  return immediateCommandResult(context, changes);
}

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
      scope: type === "character.go" ? goingScope : gestureScope,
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
