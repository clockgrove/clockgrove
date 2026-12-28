import { placeSpeedPercent, placeSpeedWords } from "@clockgrove/application";
import type { SpaceId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import {
  burningSpaces,
  type HeardSound,
  hasVisitorLights,
  heardStandingSounds,
  hidesVisitorItems,
  lookAsVisitor,
  prepareClash,
  standingSoundHeard,
  usesVisitorSenses,
  type VisitorMap,
  type VisitorSenses,
  visitorBodySenses,
  visitorHandle,
  visitorItemById,
  visitorNames,
} from "@clockgrove/kernel";
import { type HydratedWorldOwner, type VisitorHeard, visitorHeard } from "@clockgrove/persistence";
import { describePast, type PastLook } from "../../historical-look.js";
import { type LivingScene, livingLook } from "../../visitor-look.js";
import { behaviorPolicy } from "../../visitor-plot.js";
import { readVisitorTurn } from "../../visitor-turn.js";
import { actsOf, type Look, type LookFamily, type OpenAct } from "../family.js";
import { peopleHere, visiblePeople } from "../people.js";

declare module "../family.js" {
  interface LookFamilies {
    sensing: true;
  }
  interface LookReads {
    /** Where a visitor is, as the media desk draws and sounds it (`turnMedia`). */
    pastLook(stored: HydratedWorldOwner): Promise<PastLook | undefined>;
    visitorTurn(): ReturnType<typeof readVisitorTurn>;
  }
  interface LookFields {
    readonly you: PublicVisitor;
    readonly playerActs: readonly OpenAct[];
    readonly entities: LivingScene["view"]["entities"];
    readonly light: LivingScene["lighting"]["light"];
    readonly lightLeft: NonNullable<LivingScene["lighting"]["lightLeft"]>;
    readonly burning: readonly string[];
    /** Other visitors recognised by sight or sound. */
    readonly people: readonly PublicVisitor[];
    /** The looker was invited only to watch: no act is open to them. */
    readonly watching: true;
    /** The place's own speed, in percent of the world's clock, while it isn't the world's (issue 1971). */
    readonly pace: { readonly speedPercent: number; readonly says: string };
    readonly withoutHearing: true;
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
  policy: VisitorMap,
  spaceId: SpaceId,
  state: WorldState,
  senses: VisitorSenses,
  changes: readonly VisitorHeard[],
) {
  const heard = heardStandingSounds(
    policy,
    spaceId,
    new Set(burningSpaces(state, senses, policy)),
    state,
  );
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

function playerActs(look: Look): OpenAct[] {
  const {
    state,
    sight: { policy, possessions, observer },
    view: { spaceId },
  } = look;
  const { shown, inView, residents } = livingLook(look);
  const current = { state, possessions };
  const here = { ...observer, spaceId };
  const actions: OpenAct[] = [];
  for (const [id, thing] of shown) {
    const item = visitorItemById(policy, id);
    if (!item || thing.id !== visitorHandle(policy, item)) continue;
    const { entity, loose, held } = inView.get(id)!;
    if (residents.has(thing.id) && entity.spaceId === spaceId)
      actions.push({ kind: "shove", characterId: thing.id });
    if (item.cover && loose && !held && !entity.heldBy)
      actions.push({ kind: "hide", target: thing.id });
    const parent = entity.containment?.containerId;
    const container = parent && shown.get(parent);
    if (container)
      actions.push({ kind: "take-out", objectId: thing.id, containerId: container.id });
  }
  const behavior = policy.amounts && behaviorPolicy(look.resources);
  if (behavior)
    for (const { id, left, right } of behavior.amounts?.clashes ?? [])
      if (
        shown.has(left.objectId) &&
        shown.has(right.objectId) &&
        prepareClash(behavior, policy, current, here, id).ok
      )
        actions.push({ kind: "amount-clash", id });
  return actions;
}

export const sensingLookFamily: LookFamily<"sensing"> = {
  id: "sensing",
  acts: ({ installed: { policy } }) => {
    const senses = visitorBodySenses(policy);
    const hidden = hidesVisitorItems(policy);
    return [
      ...(hasVisitorLights(policy) ? actsOf("light", "extinguish") : []),
      ...(senses.includes("hearing") && (policy.standingSounds?.length || hidden)
        ? actsOf("listen")
        : []),
      ...(senses.includes("touch") && hidden ? actsOf("touch") : []),
    ];
  },
  // Issue handles after the other families have added their items and rooms.
  map: {
    order: 40,
    see: (map, { state, possessions, identity: { personaId }, senses, anchor }) =>
      anchor
        ? visitorNames(map, { state, possessions }, { personaId, senses }, anchor).policy
        : map,
  },
  glanced: ({ observer }) => observer.senses.burning,
  reads: {
    visitorTurn: (read) => readVisitorTurn(read),
    pastLook: {
      async at(read) {
        const { state, sight } = read;
        const view = lookAsVisitor(
          sight.policy,
          sight.anchor,
          state,
          sight.possessions,
          sight.observer,
        );
        if (!view.ok) return;
        return describePast({ ...read, view, watching: false, clockPolicy: undefined });
      },
    },
  },
  looks: [
    {
      order: 5,
      show(look) {
        const { view, lighting } = livingLook(look);
        return { entities: view.entities, ...lighting };
      },
    },
    {
      order: 6,
      playOnly: true,
      playerOnly: true,
      show(look) {
        const acts = playerActs(look);
        return {
          you: look.person(look.visitor.personaId),
          ...(acts.length && { playerActs: acts }),
        };
      },
    },
    {
      order: 10,
      playOnly: true,
      async show(look) {
        const people = await peopleHere(look);
        return people.length > 0 ? { people: visiblePeople(look, people) } : {};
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
        const hearing = visitorBodySenses(policy).includes("hearing")
          ? {}
          : { withoutHearing: true as const };
        if (!usesVisitorSenses(policy)) return hearing;
        const changes = await visitorHeard(client, authorization, visitor, head);
        return { ...hearing, ...heardIn(policy, view.spaceId, state, observer.senses, changes) };
      },
    },
  ],
};
