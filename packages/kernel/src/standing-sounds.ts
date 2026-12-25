import type { CommandId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";

import type { ThingLookup } from "./live-world/world-rows.js";
import type { VisitorMap } from "./visitor/map.js";

export interface StandingSound {
  readonly id: string;
  readonly spaceId?: string;
  readonly entityId?: string;
  readonly silentWhenLit?: boolean;
  readonly fromByExit?: Readonly<Record<string, string>>;
  readonly radius: number;
  readonly silentWhenBurningIn?: readonly string[];
  readonly description: string;
  readonly stopped: string;
  readonly returned: string;
}

type SoundMap = Pick<VisitorMap, "spaces"> & {
  readonly standingSounds?: readonly StandingSound[];
};

export interface SoundHearing {
  readonly kind: "sound-stopped" | "sound-returned";
  readonly soundId: string;
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId;
  readonly commandId: CommandId;
  readonly text: string;
}

function openRooms(policy: SoundMap) {
  return new Map(
    policy.spaces.filter((room) => room.denyEntry === undefined).map((room) => [room.id, room]),
  );
}

type Rooms = ReturnType<typeof openRooms>;

function source(sound: StandingSound, things?: WorldState | ThingLookup) {
  const { entityId } = sound;
  if (entityId === undefined) return sound.spaceId;
  const entity =
    typeof things === "function"
      ? things(entityId)
      : things?.entities.find((item) => item.objectId === entityId);
  if (entity?.lifecycle && entity.lifecycle.status !== "active") return undefined;
  return entity?.spaceId;
}

// The first exit on a shortest path, breaking ties in the pack's exit order.
function routes(rooms: Rooms, start: string, radius: number) {
  const exits = new Map<string, string | undefined>();
  if (!rooms.has(start)) return exits;
  exits.set(start, undefined);
  let frontier = [start];
  for (let depth = 0; depth < radius && frontier.length; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const { name, to } of rooms.get(id)!.exits) {
        if (!rooms.has(to) || exits.has(to)) continue;
        exits.set(to, exits.get(id) ?? name);
        next.push(to);
      }
    }
    frontier = next;
  }
  return exits;
}

function silent(
  policy: SoundMap,
  sound: StandingSound,
  origin: string,
  burning: ReadonlySet<string>,
) {
  if (sound.silentWhenBurningIn?.some((id) => burning.has(id))) return true;
  return (
    sound.silentWhenLit === true &&
    (!policy.spaces.find((space) => space.id === origin)?.dark ||
      reachesLight(policy, origin, burning))
  );
}

export function reachesLight(
  policy: Pick<VisitorMap, "spaces">,
  spaceId: string,
  sources: ReadonlySet<string>,
) {
  return (
    sources.has(spaceId) ||
    policy.spaces.some((s) => sources.has(s.id) && s.lights?.includes(spaceId))
  );
}

export function standingSoundActive(
  policy: SoundMap,
  id: string,
  state: WorldState,
  burning: ReadonlySet<string>,
) {
  const sound = policy.standingSounds?.find((sound) => sound.id === id);
  if (!sound) return false;
  const origin = source(sound, state);
  return origin !== undefined && !silent(policy, sound, origin, burning);
}

/** A standing sound as heard from a place, with the exit it is heard through. */
export interface HeardSound {
  /** The standing sound's description: the words it is heard as, never its id. */
  readonly sound: string;
  /** Exactly what `audibleStandingSounds` gives for it. */
  readonly text: string;
  /** The first exit on the shortest open route towards a source in another room. */
  readonly exit?: string;
}

export function heardStandingSounds(
  policy: SoundMap,
  spaceId: SpaceId,
  burning: ReadonlySet<string>,
  state?: WorldState,
): readonly HeardSound[] {
  if (!policy.standingSounds?.length) return [];
  const rooms = openRooms(policy);
  return policy.standingSounds.flatMap((sound) => {
    const origin = source(sound, state);
    if (
      !origin ||
      silent(policy, sound, origin, burning) ||
      !routes(rooms, origin, sound.radius).has(spaceId)
    )
      return [];
    return [heardAs(rooms, sound, origin, spaceId)];
  });
}

export function audibleStandingSounds(
  policy: SoundMap,
  spaceId: SpaceId,
  burning: ReadonlySet<string>,
  state?: WorldState,
): readonly string[] {
  return heardStandingSounds(policy, spaceId, burning, state).map((heard) => heard.text);
}

// The description followed by the phrase for the first exit toward a distant source.
function heardAs(rooms: Rooms, sound: StandingSound, origin: string, spaceId: string): HeardSound {
  const exit = origin === spaceId ? undefined : routes(rooms, spaceId, rooms.size).get(origin);
  if (!exit) return { sound: sound.description, text: sound.description };
  const from =
    sound.fromByExit && Object.hasOwn(sound.fromByExit, exit) ? ` ${sound.fromByExit[exit]}` : "";
  return { sound: sound.description, text: `${sound.description}${from}`, exit };
}

/**
 * Sound `id` as a listener at `spaceId` hears it, by `audibleStandingSounds`' rule,
 * whether or not it sounds now; undefined when the listener is out of its reach.
 */
export function standingSoundHeard(
  policy: SoundMap,
  id: string,
  spaceId: SpaceId,
  state?: WorldState | ThingLookup,
): HeardSound | undefined {
  const sound = policy.standingSounds?.find((sound) => sound.id === id);
  const origin = sound && source(sound, state);
  if (!sound || !origin) return undefined;
  const rooms = openRooms(policy);
  if (!routes(rooms, origin, sound.radius).has(spaceId)) return undefined;
  return heardAs(rooms, sound, origin, spaceId);
}

/** Compare the whole act so moving a flame between two silencing rooms makes no false return. */
export function standingSoundChanges(
  policy: SoundMap,
  commandId: CommandId,
  listeners: ReadonlyMap<WorldPersonaId, SpaceId>,
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
  states?: {
    readonly before: WorldState | ThingLookup;
    readonly after: WorldState | ThingLookup;
  },
): readonly SoundHearing[] {
  if (!policy.standingSounds?.length || !listeners.size) return [];
  const changes: SoundHearing[] = [];
  const rooms = openRooms(policy);
  const personas = [...listeners.keys()].sort();
  for (const sound of policy.standingSounds) {
    const previous = source(sound, states?.before);
    const origin = source(sound, states?.after);
    if (!previous || !origin) continue;
    const stopped = silent(policy, sound, origin, after);
    if (stopped === silent(policy, sound, previous, before)) continue;
    const heard = routes(rooms, origin, sound.radius);
    for (const personaId of personas) {
      const spaceId = listeners.get(personaId)!;
      if (heard.has(spaceId)) {
        changes.push({
          kind: stopped ? "sound-stopped" : "sound-returned",
          soundId: sound.id,
          personaId,
          spaceId,
          commandId,
          text: stopped ? sound.stopped : sound.returned,
        });
      }
    }
  }
  return changes;
}
