// package-export: *
import { isCharacter, ownerOf, type WorldState } from "@clockgrove/domain";
import { canCount, visitorBodySenses } from "./body-senses.js";
import { describeCondition, visitorCondition } from "./condition.js";
import type { VisitorObserver } from "./knowledge.js";
import { ambientDark, visitorRoomSight } from "./light.js";
import type { CarryingMap } from "./loads.js";
import type { VisitorMap } from "./map.js";
import { visiblePlayerFacts } from "./player-care.js";
import { playerMap } from "./player-profile.js";
import { type Possession, visitorInventory } from "./possessions.js";
import { visitorInView } from "./reach.js";
import { visitorSpace } from "./rooms.js";
import { type lookAsVisitor, UNSEEN, waysToTry } from "./scene.js";
import { touchDescription } from "./thing-readings.js";
import {
  nameReading,
  visitorHandle,
  visitorItem,
  visitorItemById,
  visitorItemsOf,
} from "./things.js";
import { placeLightWords, visiblePlace } from "./visible-place.js";
import { visibleThings, visibleTraits } from "./visible-things.js";

type Room = Extract<ReturnType<typeof lookAsVisitor>, { ok: true }>;
type Thing = Room["entities"][number] & {
  lit?: boolean;
  container?: Pick<Room["entities"][number], "id" | "name" | "proper" | "article">;
};
export type LivingScene = {
  view: Omit<Room, "entities"> & { readonly entities: readonly Thing[] };
  lighting: {
    light: "dark" | "illuminated" | "ambient";
    visibleFacts?: ReturnType<typeof visibleThings>;
    lightWords?: string;
    burning?: readonly string[];
    lightLeft?: Pick<Thing, "id" | "name" | "proper" | "article"> & {
      left: number;
      capacity: number;
    };
  };
  carried: Thing[];
  made: { id: string; name: string; description: string }[];
  ways: Room["exits"];
  residents: ReadonlySet<string>;
  inView: NonNullable<ReturnType<typeof visitorInView>>;
  shown: ReadonlyMap<string, Thing>;
};

type Read = {
  state: WorldState;
  view: Room;
  sight: {
    policy: VisitorMap;
    facts?: CarryingMap["facts"];
    observer: VisitorObserver;
    possessions: readonly Possession[];
    anchor: Room["spaceId"] | null;
  };
};
// Sensing and elements share one reach pass for this read.
const scenes = new WeakMap<Read, LivingScene>();

/** Public placements and lights for both the visitor and the world. */
export function livingLook(read: Read): LivingScene {
  const previous = scenes.get(read);
  if (previous) return previous;
  const {
    state,
    view: base,
    sight: { policy, possessions, observer },
  } = read;
  const { visible, sightless } = visitorRoomSight(policy, base.spaceId, state, observer.senses);
  const senses = visitorBodySenses(policy);
  const sight = !sightless;
  const light = !visible
    ? "dark"
    : ambientDark(visitorSpace(policy, base.spaceId), state)
      ? "illuminated"
      : "ambient";

  const burning = new Set<string>(observer.senses.burning);
  const inView = visitorInView(policy, { state, possessions }, observer, base.spaceId)!;
  const loose = new Map(base.entities.map((item) => [item.id, item]));
  const residents = new Set<string>();
  const shown = new Map<string, Thing>();
  const flames = new Set<string>();
  const placements = new Map<string, Thing>();
  // A pack may let either hearing or touch find the same object.
  const touched =
    !visible && senses.includes("touch")
      ? new Set(
          observer.senses.discoveries
            .flatMap((find) =>
              find.touch && find.personaId === observer.personaId ? [find.objectId] : [],
            )
            .concat(observer.senses.felt ?? []),
        )
      : undefined;
  const tactilePolicy =
    touched?.size && read.sight.facts ? { ...policy, facts: read.sight.facts } : policy;
  let lightLeft: LivingScene["lighting"]["lightLeft"];
  let carriedLight = false;
  // Reach yields parents before children. A discoverable but still unknown parent
  // hides its entire subtree, even if the child has no discovery rule.
  for (const [id, seen] of inView) {
    const parent = seen.entity.containment?.containerId;
    const item = visitorItemById(policy, id);
    if (!item) continue;
    const status = visitorCondition(policy, state, seen.entity, burning.has(id));
    const lamp =
      sight &&
      !visible &&
      parent &&
      !status.ash &&
      item.light &&
      !item.group &&
      !policy.secretElements?.has(id);
    if (parent && !lamp && (!visible || !shown.has(parent))) continue;
    const felt = seen.loose && !seen.held && touched?.has(seen.entity.objectId);
    if (sight && !visible && !seen.held && !lamp && !felt) continue;
    const view = visitorItem(policy, observer, item, visible, seen.entity);
    if (!view || (!felt && seen.loose && !seen.held && !loose.has(view.id))) continue;
    const individual = view.id === visitorHandle(policy, item);
    const thing: Thing = visible
      ? {
          ...view,
          description:
            seen.held || individual
              ? describeCondition(view.description, status)
              : view.description,
        }
      : {
          id: view.id,
          name: view.name,
          ...(individual &&
            (seen.entity.made ? item.proper && { proper: true as const } : nameReading(item))),
          description: felt
            ? touchDescription(
                tactilePolicy,
                state,
                { ...observer, spaceId: base.spaceId },
                seen.entity,
              )
            : UNSEEN,
        };
    if (!status.ash && !policy.secretElements?.has(id)) {
      const fuel = seen.entity.resource;
      if (
        individual &&
        item.light &&
        !seen.carriedOpenly &&
        !anotherOwner(policy, state, id, observer) &&
        fuel?.capacity !== undefined &&
        (visible || (seen.held && canCount(policy, seen.entity, visible))) &&
        (!lightLeft || (seen.held && !carriedLight))
      ) {
        lightLeft = {
          id: thing.id,
          name: thing.name,
          ...nameReading(thing),
          left: fuel.quantity,
          capacity: fuel.capacity,
        };
        carriedLight = seen.held;
      }
      if (lamp || (visible && (item.light || status.lit))) thing.lit = status.lit;
      else if (sight && !visible && seen.held && item.light && !status.lit) {
        thing.lit = false;
      }
    }
    if (individual && isCharacter(seen.entity)) residents.add(view.id);
    shown.set(id, thing);
    if (thing.lit && status.burning) flames.add(thing.id);
  }
  // Collapse groups separately at each public placement, in pack order.
  for (const item of visitorItemsOf(policy, shown.keys())) {
    const thing = shown.get(item.id)!;
    const seen = inView.get(item.id)!;
    if (seen.held) continue;
    const parent = seen.entity.containment?.containerId;
    const holder = visible && parent ? shown.get(parent) : undefined;
    const key = JSON.stringify([thing.id, holder?.id]);
    const existing = placements.get(key);
    if (existing) {
      if (thing.lit !== undefined) existing.lit ||= thing.lit;
      continue;
    }
    const entry = seen.loose && !touched?.has(seen.entity.objectId) ? loose.get(thing.id)! : thing;
    placements.set(key, {
      ...entry,
      ...(thing.lit !== undefined && { lit: thing.lit }),
      ...(holder && { container: { id: holder.id, name: holder.name, ...nameReading(holder) } }),
    });
  }

  // Each possession counts even when several share a public handle.
  const carried = visitorInventory(possessions, observer.personaId).flatMap(
    (id) => shown.get(id) ?? [],
  );
  const ways = waysToTry(policy, base, observer, visible);
  const made =
    visible && policy.commons
      ? (state.commons?.objects ?? [])
          .filter(({ spaceId }) => spaceId === base.spaceId)
          .map(({ objectId, name, description }) => ({ id: objectId, name, description }))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      : [];
  const scene: LivingScene = {
    ways,
    made,
    view: { ...base, entities: [...placements.values()] },
    lighting: {
      light,
      ...(lightLeft && { lightLeft }),
      ...(flames.size && { burning: [...flames] }),
    },
    carried,
    residents,
    inView,
    shown,
  };
  if (visible) {
    const map = read.sight.facts ? { ...policy, facts: read.sight.facts } : policy;
    const facts = [
      ...visiblePlace(map, state, base.spaceId),
      ...visibleThings(map, state, scene, observer),
    ];
    if (facts.length) scene.lighting.visibleFacts = facts;
    const words = placeLightWords(map, state, base.spaceId);
    if (words) scene.lighting.lightWords = words;
  }
  scenes.set(read, scene);
  return scene;
}

/** A public glance cannot inspect the contents of someone else's property. */
export function anotherOwner(
  policy: VisitorMap,
  state: WorldState,
  id: string,
  observer: VisitorObserver,
) {
  const owner = ownerOf(state, policy.ownership, id)?.owner;
  return !!owner && !(owner.kind === "persona" && owner.personaId === observer.personaId);
}

/** Extend the same scene only with bodies on the authorised, recognised roster. */
export function rosterFacts(read: Read, people: readonly string[]) {
  const {
    state,
    sight: { policy, facts, observer },
    view,
  } = read;
  if (!people.length || !state.visitors?.length) return {};
  const { lighting } = livingLook(read);
  if (lighting.light === "dark") return {};
  const map = facts ? { ...policy, facts } : policy;
  const present = new Set(people);
  const visibleFacts = [...(lighting.visibleFacts ?? [])];
  for (const body of state.visitors) {
    const subject = body.personaId;
    if (
      body.spaceId !== view.spaceId ||
      !present.has(subject) ||
      body.steppedOut?.mode === "out" ||
      subject === observer.personaId
    )
      continue;
    for (const { fact, value, words } of [
      ...visibleTraits(playerMap(map, state, body)),
      ...visiblePlayerFacts(state, policy, observer, undefined, body),
    ]) {
      if (typeof value === "string")
        visibleFacts.push({ subject, fact, value, words, senses: ["sight"] });
    }
  }
  return visibleFacts.length ? { visibleFacts } : {};
}
