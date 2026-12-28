// package-export: *

import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { type SoundCue, soundBearing } from "@clockgrove/contracts";
import type { CommonsState, WorldState } from "@clockgrove/domain";
import type { WorldPerceptionPolicy } from "../cognition/perceptions.js";
import { declaredActors } from "../perception/declarations.js";
import {
  resolveVisitorSoundAudience,
  resolveVisitorSpeechAudience,
} from "../perception/resolver.js";
import type { VisitorMap } from "./map.js";
import { roomsWithBuilt, routes } from "./routes.js";
import { openings } from "./spans.js";
import { residentUses, visitorWitnesses } from "./witnesses.js";

/**
 * The sounds a visitor makes on purpose. `carries` is how loud it is: how many ways out it is heard
 * beyond the room. `lengthMs` is how long it goes on in world time, and `doing` tells it. Decisions
 * (issue 2058): a hum stays in the room, and what is meant to summon goes furthest.
 */
export const VISITOR_SOUNDS = Object.freeze({
  sing: { carries: 1, lengthMs: 30_000, doing: "singing" },
  hum: { carries: 0, lengthMs: 20_000, doing: "humming" },
  whistle: { carries: 2, lengthMs: 3_000, doing: "whistling" },
  call: { carries: 2, lengthMs: 2_000, doing: "calling out" },
  knock: { carries: 1, lengthMs: 2_000, doing: "knocking" },
  clap: { carries: 1, lengthMs: 5_000, doing: "clapping" },
  noise: { carries: 1, lengthMs: 3_000, doing: "making a noise" },
} as const satisfies Record<
  string,
  { carries: number; lengthMs: number; doing: SoundCue["effect"] }
>);
export type VisitorSoundKind = keyof typeof VISITOR_SOUNDS;

export function isVisitorSoundKind(value: unknown): value is VisitorSoundKind {
  return typeof value === "string" && Object.hasOwn(VISITOR_SOUNDS, value);
}

/** Each room a sound made in `spaceId` reaches, by how many ways out away it is. */
export function visitorSoundReach(
  policy: Pick<VisitorMap, "spaces">,
  commons: CommonsState | undefined,
  spaceId: string,
  carries: number | "footsteps",
  state?: Pick<WorldState, "fastenings">,
): ReadonlyMap<string, number> {
  const rooms = roomsWithBuilt(openings(policy, state), commons);
  const reached = new Map(
    [
      ...routes(rooms, spaceId, carries === "footsteps" ? VISITOR_SOUNDS.noise.carries : carries),
    ].map(([id, { ways }]) => [id, ways]),
  );
  // A one-way passage still carries the sound of a laden arrival back through it.
  if (carries === "footsteps" && reached.has(spaceId)) {
    for (const [id, room] of rooms) {
      if (!reached.has(id) && room.exits.some((exit) => exit.to === spaceId)) reached.set(id, 1);
    }
  }
  return reached;
}

/** The way out of `listener`'s room by which a sound made in `origin` comes to it, if one leads there. */
export function visitorSoundComesBy(
  policy: Pick<VisitorMap, "spaces">,
  commons: CommonsState | undefined,
  listener: string,
  origin: string,
  state?: Pick<WorldState, "fastenings">,
): string | undefined {
  const rooms = roomsWithBuilt(openings(policy, state), commons);
  return routes(rooms, listener, rooms.size).get(origin)?.exit;
}

export interface HeardVisitorSound {
  /** The characters in the room who heard it in full. */
  readonly witnesses: readonly string[];
  /** Those of them who could also see who made it. */
  readonly saw: readonly string[];
  /** The characters who heard it faintly, and the room each was in. */
  readonly faint: readonly {
    readonly actorId: string;
    readonly spaceId: string;
    readonly distance?: number;
    readonly bearing?: NonNullable<SoundCue["bearing"]>;
  }[];
}

/** Who hears a sound: by its loudness, the ways out between, the world's hearing range and its rain. */
export function heardVisitorSound(
  kind: VisitorSoundKind,
  {
    state,
    spaceId,
    personaId,
    dark,
    map,
    perceivers,
  }: {
    readonly state: WorldState;
    readonly spaceId: SpaceId;
    readonly personaId: WorldPersonaId;
    readonly dark: boolean;
    readonly map: Pick<VisitorMap, "spaces">;
    readonly perceivers: WorldPerceptionPolicy | undefined;
  },
  carries: number = VISITOR_SOUNDS[kind].carries,
): HeardVisitorSound {
  const reach = visitorSoundReach(map, state.commons, spaceId, carries, state);
  // Resolve against the openings at the instant of hearing, even on journal recovery.
  const bearings = new Map<string, SoundCue["bearing"]>();
  const faintAt = (listener: string) => {
    if (!bearings.has(listener))
      bearings.set(
        listener,
        soundBearing(visitorSoundComesBy(map, state.commons, listener, spaceId, state)),
      );
    const bearing = bearings.get(listener);
    return { distance: reach.get(listener) ?? 1, ...(bearing && { bearing }) };
  };
  const bodies = new Map<string, (typeof state.entities)[number]>(
    state.entities.map((one) => [one.objectId, one]),
  );
  const uses = (id: string, sense: "sight" | "hearing") => {
    const actor = bodies.get(id);
    return actor && residentUses(map, actor, sense);
  };
  if (!perceivers) {
    const witnesses = visitorWitnesses(state, spaceId).arrivals.filter((id) => uses(id, "hearing"));
    const faint = [...reach.keys()]
      .filter((id) => id !== spaceId)
      .flatMap((id) =>
        visitorWitnesses(state, id as SpaceId)
          .arrivals.filter((id) => uses(id, "hearing"))
          .map((actorId) => ({
            actorId,
            spaceId: id,
            ...faintAt(id),
          })),
      )
      .sort((a, b) => (a.actorId < b.actorId ? -1 : 1));
    return { witnesses, saw: dark ? [] : witnesses.filter((id) => uses(id, "sight")), faint };
  }
  const { policy } = perceivers;
  const declared = declaredActors(perceivers);
  const heard = resolveVisitorSoundAudience(state, spaceId, personaId, reach, policy).filter(
    ({ observerId }) => declared.has(observerId) && uses(observerId, "hearing"),
  );
  const seen = dark
    ? new Set<string>()
    : resolveVisitorSpeechAudience(state, spaceId, personaId, "sight", policy);
  const witnesses = heard
    .filter(({ detailLevel }) => detailLevel === "full")
    .map(({ observerId }) => observerId);
  const rooms = new Map(
    state.entities.map((entity) => [entity.objectId as string, entity.spaceId]),
  );
  return {
    witnesses,
    saw: witnesses.filter((id) => seen.has(id) && uses(id, "sight")),
    faint: heard
      .filter(({ detailLevel }) => detailLevel !== "full")
      .map(({ observerId }) => ({
        actorId: observerId,
        spaceId: rooms.get(observerId)!,
        ...faintAt(rooms.get(observerId)!),
      })),
  };
}
