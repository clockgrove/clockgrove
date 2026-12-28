// package-export: *
import { isCharacter, type WorldState } from "@clockgrove/domain";
import { visitorBodySenses } from "./body-senses.js";
import { describeUseCondition } from "./effects.js";
import type { VisitorObserver } from "./knowledge.js";
import { visitorDark } from "./light.js";
import type { VisitorMap } from "./map.js";
import { type Possession, visitorInventory } from "./possessions.js";
import { visitorInView } from "./reach.js";
import { remembersVisitorExit, visitorSpace } from "./rooms.js";
import { type lookAsVisitor, UNSEEN } from "./scene.js";
import {
  nameReading,
  visitorHandle,
  visitorItem,
  visitorItemById,
  visitorItemsOf,
} from "./things.js";

type Room = Extract<ReturnType<typeof lookAsVisitor>, { ok: true }>;
type Thing = Room["entities"][number] & {
  lit?: boolean;
  container?: Pick<Room["entities"][number], "id" | "name" | "proper" | "article">;
};
export type LivingScene = {
  view: Omit<Room, "entities"> & { readonly entities: readonly Thing[] };
  lighting: { light: "dark" | "lantern" | "daylight"; burning?: readonly string[] };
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
    observer: VisitorObserver;
    possessions: readonly Possession[];
    anchor: Room["spaceId"] | null;
  };
};
// Sensing and elements share one reach pass for this read.
const scenes = new WeakMap<Read, LivingScene>();

/** Public placements and lights for both the visitor and the media desk. */
export function livingLook(read: Read): LivingScene {
  const previous = scenes.get(read);
  if (previous) return previous;
  const {
    state,
    view: base,
    sight: { policy, possessions, observer },
  } = read;
  const dark = visitorDark(policy, base.spaceId, state, observer.senses);
  const sight = visitorBodySenses(policy).includes("sight");
  const light =
    !sight || dark ? "dark" : visitorSpace(policy, base.spaceId)?.dark ? "lantern" : "daylight";
  const visible = light !== "dark";
  const burning = new Set<string>(observer.senses.burning);
  const inView = visitorInView(policy, { state, possessions }, observer, base.spaceId)!;
  const loose = new Map(base.entities.map((item) => [item.id, item]));
  const residents = new Set<string>();
  const shown = new Map<string, Thing>();
  const placements = new Map<string, Thing>();
  // Reach yields parents before children. A discoverable but still unknown parent
  // hides its entire subtree, even if the child has no discovery rule.
  for (const [id, seen] of inView) {
    const parent = seen.entity.containment?.containerId;
    const item = visitorItemById(policy, id);
    if (!item) continue;
    const lamp =
      sight && dark && parent && item.light && !item.group && !policy.secretElements?.has(id);
    if (parent && !lamp && (!visible || !shown.has(parent))) continue;
    if (sight && dark && !seen.held && !lamp) continue;
    const view = visitorItem(policy, observer, item, visible, seen.entity);
    if (!view || (seen.loose && !seen.held && !loose.has(view.id))) continue;
    const individual = view.id === visitorHandle(policy, item);
    const thing: Thing = visible
      ? {
          ...view,
          description:
            view.description + (seen.held ? describeUseCondition(seen.entity.useCondition) : ""),
        }
      : {
          id: view.id,
          name: view.name,
          ...(individual &&
            (seen.entity.made ? item.proper && { proper: true as const } : nameReading(item))),
          description: UNSEEN,
        };
    if (!policy.secretElements?.has(id)) {
      const fire = state.elements?.things[id]?.heat === "burning";
      if (lamp || (visible && (item.light || fire))) thing.lit = fire || burning.has(id);
      else if (sight && dark && seen.held && item.light && !fire && !burning.has(id)) {
        thing.lit = false;
      }
    }
    if (individual && isCharacter(seen.entity)) residents.add(view.id);
    shown.set(id, thing);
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
    const entry = seen.loose ? loose.get(thing.id)! : thing;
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
  // Include visible carried lights alongside room fires.
  const flames = new Set<string>();
  for (const thing of shown.values()) if (thing.lit) flames.add(thing.id);
  const room = visitorSpace(policy, base.spaceId);
  const ways = visible
    ? base.exits
    : (room?.exits ?? []).flatMap((exit) =>
        (sight && exit.lit) || (room && remembersVisitorExit(policy, observer, room, exit))
          ? [{ name: exit.name }]
          : [],
      );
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
    lighting: { light, ...(flames.size && { burning: [...flames] }) },
    carried,
    residents,
    inView,
    shown,
  };
  scenes.set(read, scene);
  return scene;
}
