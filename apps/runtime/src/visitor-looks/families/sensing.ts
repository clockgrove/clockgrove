import { placeSpeedPercent, placeSpeedWords } from "@clockgrove/application";
import type { SpaceId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import {
  burningSpaces,
  type HeardSound,
  heardStandingSounds,
  standingSoundHeard,
  usesVisitorSenses,
  type VisitorSenses,
  visitorDark,
} from "@clockgrove/kernel";
import { presentVisitors, type VisitorHeard, visitorHeard } from "@clockgrove/persistence";
import { seesVisitorsAt } from "../../scene-perceptions.js";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    sensing: true;
  }
  interface LookFields {
    /** For a guest looker who can see: the other visitors here, guests and signed-in alike. */
    readonly people: readonly PublicVisitor[];
    /** The looker was invited only to watch: no act is open to them. */
    readonly watching: true;
    /** The place's own speed, in percent of the world's clock, while it isn't the world's (issue 1971). */
    readonly pace: { readonly speedPercent: number; readonly says: string };
    readonly sounds: readonly string[];
    /** Each of `sounds` by its description, never its id, with the exit a distant one comes through. */
    readonly heard: readonly HeardSound[];
    /** Each change names its sound, and the exit it was heard through, as `heard` does. */
    readonly soundChanges: readonly (VisitorHeard["change"] & {
      readonly sound?: string;
      readonly distanceM?: number;
      readonly exit?: string;
    })[];
  }
}

/**
 * What a visitor hears where they are, and each change they heard, by the sound's description. A
 * change keeps the exit it was heard through then, wherever its source is now.
 */
function heardIn(
  policy: Parameters<typeof heardStandingSounds>[0],
  spaceId: SpaceId,
  state: WorldState,
  senses: VisitorSenses,
  changes: readonly VisitorHeard[],
) {
  const heard = heardStandingSounds(policy, spaceId, new Set(burningSpaces(state, senses)), state);
  const declared = new Map(policy.standingSounds?.map((sound) => [sound.id, sound]));
  return {
    sounds: heard.map(({ text }) => text),
    heard,
    soundChanges: changes.map(({ change, ...hearing }) => {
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
        ...change,
        ...(sound === undefined ? {} : { sound }),
        ...(exit === undefined ? {} : { exit }),
        ...(distanceM === undefined ? {} : { distanceM }),
      };
    }),
  };
}

export const sensingLookFamily: LookFamily<"sensing"> = {
  id: "sensing",
  glanced: ({ observer }) => observer.senses.burning,
  looks: [
    {
      order: 10,
      async show({ client, authorization, visitor, state, resources, person, ...look }) {
        const { view, guest, sight } = look;
        // Only a shared guest's look lists who is here: a signed-in visitor's look keeps its
        // existing shape and never names another visitor's persona. The guest sees them only as a
        // scene observer would: not in the dark, and with the perception policy's full sight.
        if (
          !guest ||
          visitorDark(sight.policy, view.spaceId, state, sight.observer.senses) ||
          !seesVisitorsAt(state, resources, view.spaceId, visitor.personaId)
        )
          return {};
        const people = await presentVisitors(client, authorization, visitor, sight.beside);
        return people.length > 0 ? { people: people.map(person) } : {};
      },
    },
    { order: 40, show: ({ watching }) => (watching ? { watching } : {}) },
    {
      order: 45,
      show({ clockPolicy }) {
        const speedPercent = clockPolicy === undefined ? 100 : placeSpeedPercent(clockPolicy);
        const says = placeSpeedWords(speedPercent);
        return says === undefined ? {} : { pace: { speedPercent, says } };
      },
    },
    {
      order: 80,
      async show({ client, authorization, visitor, head, view, state, sight }) {
        const { policy, observer } = sight;
        if (!usesVisitorSenses(policy)) return {};
        const changes = await visitorHeard(client, authorization, visitor, head);
        return heardIn(policy, view.spaceId, state, observer.senses, changes);
      },
    },
  ],
};
