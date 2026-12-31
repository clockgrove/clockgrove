// package-export: *

import type { CommandId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { readingOf, type ThingLookup } from "./live-world/world-rows.js";
import { ambientDark, lightTargets } from "./visitor/light.js";
import type { VisitorMap } from "./visitor/map.js";
import { openRooms, type Rooms, routes } from "./visitor/routes.js";
import { openings } from "./visitor/spans.js";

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
  /** Set by the living runtime, never by a pack or a private turn game. */
  readonly livingSounds?: boolean;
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

function source(
  sound: StandingSound,
  things: WorldState | ThingLookup | undefined,
  living: boolean | undefined,
) {
  const { entityId } = sound;
  if (entityId === undefined) return sound.spaceId;
  const entity =
    typeof things === "function"
      ? things(entityId)
      : things?.entities.find((item) => item.objectId === entityId);
  if (entity?.lifecycle && entity.lifecycle.status !== "active") return undefined;
  if (entity?.useCondition?.broken || entity?.useCondition?.consumed) return undefined;
  if (living && (readingOf(things, entityId)?.ash || entity?.resource?.quantity === 0))
    return undefined;
  return entity?.spaceId;
}

function silent(
  policy: SoundMap,
  sound: StandingSound,
  origin: string,
  burning: ReadonlySet<string>,
  state?: WorldState | ThingLookup,
) {
  if (sound.silentWhenBurningIn?.some((id) => burning.has(id))) return true;
  return (
    sound.silentWhenLit === true &&
    (!ambientDark(
      policy.spaces.find((space) => space.id === origin),
      state,
    ) ||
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
    policy.spaces.some((s) => sources.has(s.id) && lightTargets(s).includes(spaceId))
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
  const origin = source(sound, state, policy.livingSounds);
  return origin !== undefined && !silent(openings(policy, state), sound, origin, burning, state);
}

/** A standing sound as heard from a place, with the exit it is heard through. */
export interface HeardSound {
  /** The standing sound's description: the words it is heard as, never its id. */
  readonly sound: string;
  /** Exactly what `audibleStandingSounds` gives for it. */
  readonly text: string;
  readonly distanceM?: number;
  /** The first exit on the shortest open route towards a source in another room. */
  readonly exit?: string;
}

export function heardStandingSounds(
  policy: SoundMap,
  spaceId: SpaceId,
  burning: ReadonlySet<string>,
  state?: WorldState,
  heard?: (id: string) => void,
): readonly HeardSound[] {
  if (!policy.standingSounds?.length) return [];
  const sounds = policy.standingSounds;
  policy = openings(policy, state);
  const rooms = openRooms(policy);
  return sounds.flatMap((sound) => {
    const origin = source(sound, state, policy.livingSounds);
    if (!origin || silent(policy, sound, origin, burning, state)) return [];
    const route = routes(rooms, origin, sound.radius).get(spaceId);
    if (!route) return [];
    heard?.(sound.id);
    return [heardAs(rooms, sound, origin, spaceId, route.ways)];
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
function heardAs(
  rooms: Rooms,
  sound: StandingSound,
  origin: string,
  spaceId: string,
  ways: number,
): HeardSound {
  // The listener's route back can be shorter, longer or missing. Only hearing sets distance.
  const mix = ways === 0 ? {} : { distanceM: 1 + ways };
  const exit =
    origin === spaceId ? undefined : routes(rooms, spaceId, rooms.size).get(origin)?.exit;
  if (!exit) return { ...mix, sound: sound.description, text: sound.description };
  const from =
    sound.fromByExit && Object.hasOwn(sound.fromByExit, exit) ? ` ${sound.fromByExit[exit]}` : "";
  return { ...mix, sound: sound.description, text: `${sound.description}${from}`, exit };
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
  const origin = sound && source(sound, state, policy.livingSounds);
  if (!sound || !origin) return undefined;
  const rooms = openRooms(openings(policy, state));
  const route = routes(rooms, origin, sound.radius).get(spaceId);
  return route && heardAs(rooms, sound, origin, spaceId, route.ways);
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
    /** Living commands also report a source entering or leaving earshot. */
    readonly trackSource?: boolean;
    /** Actual silence at the source, independent of which listeners were in range. */
    readonly stopped?: (sound: string) => void;
    readonly crossing?: { readonly personaId: WorldPersonaId; readonly fromSpaceId: SpaceId };
    /** Consult the room index only inside the sound's reach. Resolve a bearing only on demand. */
    readonly reached?: (
      room: string,
      stopped: boolean,
      heard: () => HeardSound,
      words: string,
      continuousFrom?: string,
    ) => void;
  },
): readonly SoundHearing[] {
  if (!policy.standingSounds?.length || (!listeners.size && !states?.reached && !states?.stopped))
    return [];
  const changes: SoundHearing[] = [];
  const prior = openings(policy, states?.before);
  const next = openings(policy, states?.after);
  const newRooms = openRooms(next);
  const oldRooms = states?.trackSource && prior !== next ? openRooms(prior) : newRooms;
  const personas = [...listeners.keys()].sort();
  for (const sound of policy.standingSounds) {
    const previous = source(sound, states?.before, states?.trackSource);
    const origin = source(sound, states?.after, states?.trackSource);
    // Turn games compare silence at the source and deliver at its final position.
    if (!states?.trackSource && (!previous || !origin)) continue;
    const was =
      previous && !silent(prior, sound, previous, before, states?.before)
        ? states?.trackSource
          ? previous
          : origin
        : undefined;
    const now = origin && !silent(next, sound, origin, after, states?.after) ? origin : undefined;
    if (was && !now) states?.stopped?.(sound.id);
    if (was === now) continue;
    // Listeners who crossed with an audible source never lost it, even at radius zero.
    const continuousFrom = (room: string) => (room === now ? was : undefined);
    const left = was ? routes(oldRooms, was, sound.radius) : undefined;
    const entered = now ? routes(newRooms, now, sound.radius) : undefined;
    if (states?.reached) {
      for (const [from, rooms, range, other, stopped] of [
        [was, oldRooms, left, entered, true],
        [now, newRooms, entered, left, false],
      ] as const) {
        if (!range || !from) continue;
        for (const [room, route] of range) {
          if (other?.has(room)) continue;
          states.reached(
            room,
            stopped,
            () => heardAs(rooms, sound, from, room, route.ways),
            stopped ? sound.stopped : sound.returned,
            continuousFrom(room),
          );
        }
      }
    }
    for (const personaId of personas) {
      const spaceId = listeners.get(personaId)!;
      if (
        states?.crossing?.personaId === personaId &&
        states.crossing.fromSpaceId === continuousFrom(spaceId)
      )
        continue;
      const stopped = !!left?.has(spaceId);
      if (stopped === !!entered?.has(spaceId)) continue;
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
  return changes;
}
