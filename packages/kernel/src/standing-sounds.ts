import type { CommandId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { VisitorMap } from "./visitors.js";

export interface StandingSound {
  readonly id: string;
  readonly spaceId: string;
  readonly radius: number;
  readonly silentWhenBurningIn: readonly string[];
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

function earshot(rooms: ReturnType<typeof openRooms>, sound: StandingSound) {
  const heard = new Set<string>();
  if (!rooms.has(sound.spaceId)) return heard;
  heard.add(sound.spaceId);
  let frontier = [sound.spaceId];
  for (let depth = 0; depth < sound.radius && frontier.length; depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const { to } of rooms.get(id)!.exits) {
        if (!rooms.has(to) || heard.has(to)) continue;
        heard.add(to);
        next.push(to);
      }
    }
    frontier = next;
  }
  return heard;
}

function silent(sound: StandingSound, burning: ReadonlySet<string>) {
  return sound.silentWhenBurningIn.some((id) => burning.has(id));
}

export function audibleStandingSounds(
  policy: SoundMap,
  spaceId: SpaceId,
  burning: ReadonlySet<string>,
): readonly string[] {
  if (!policy.standingSounds?.length) return [];
  const rooms = openRooms(policy);
  return policy.standingSounds.flatMap((sound) =>
    !silent(sound, burning) && earshot(rooms, sound).has(spaceId) ? [sound.description] : [],
  );
}

/** Compare the whole act so moving a flame between two silencing rooms makes no false return. */
export function standingSoundChanges(
  policy: SoundMap,
  commandId: CommandId,
  listeners: ReadonlyMap<WorldPersonaId, SpaceId>,
  before: ReadonlySet<string>,
  after: ReadonlySet<string>,
): readonly SoundHearing[] {
  if (!policy.standingSounds?.length || !listeners.size) return [];
  const changes: SoundHearing[] = [];
  const rooms = openRooms(policy);
  const personas = [...listeners.keys()].sort();
  for (const sound of policy.standingSounds) {
    const stopped = silent(sound, after);
    if (stopped === silent(sound, before)) continue;
    const heard = earshot(rooms, sound);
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
