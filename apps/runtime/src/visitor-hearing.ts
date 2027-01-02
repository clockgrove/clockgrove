import type { VisitorMap } from "@clockgrove/kernel";
import type { VisitorHeard } from "@clockgrove/persistence";

/** Describe the sound using the direction recorded when the listener heard it. */
export function describeHearing(policy: VisitorMap) {
  const declared = new Map(policy.standingSounds?.map((sound) => [sound.id, sound]));
  return (hearing: VisitorHeard) => {
    const { soundId, exit, distanceM } = hearing;
    const sound = declared.get(soundId)?.description;
    return {
      kind: hearing.change.kind,
      ...(sound === undefined ? {} : { sound }),
      ...(exit === undefined ? {} : { exit }),
      ...(distanceM === undefined ? {} : { distanceM }),
    };
  };
}
