import type { WorldState } from "@clockgrove/domain";
import { standingSoundHeard, type VisitorMap } from "@clockgrove/kernel";
import type { VisitorHeard } from "@clockgrove/persistence";

/** Resolve only public sound details, using the listener's location at the time. */
export function describeHearing(policy: VisitorMap, state: WorldState) {
  const declared = new Map(policy.standingSounds?.map((sound) => [sound.id, sound]));
  return (hearing: VisitorHeard) => {
    const { soundId, spaceId: at, distanceM } = hearing;
    const source = declared.get(soundId);
    const sound = source?.description;
    // A hearing journaled before its exit was recorded: a sound of a place is still where it was,
    // but where a thing's sound came from then is not known.
    const exit =
      hearing.exit ??
      (source?.entityId === undefined
        ? standingSoundHeard(policy, soundId, at, state)?.exit
        : undefined);
    return {
      kind: hearing.change.kind,
      ...(sound === undefined ? {} : { sound }),
      ...(exit === undefined ? {} : { exit }),
      ...(distanceM === undefined ? {} : { distanceM }),
    };
  };
}
