import { isCharacter } from "@clockgrove/domain";
import {
  UNSEEN,
  visitorBodySenses,
  visitorDark,
  visitorHandle,
  visitorInView,
  visitorInventory,
  visitorItem,
  visitorItemById,
  visitorItemsOf,
  visitorSpace,
} from "@clockgrove/kernel";
import type { Look } from "./visitor-looks/family.js";

type Room = Look["view"];
type Thing = Room["entities"][number] & { lit?: boolean; container?: { id: string; name: string } };
export type LivingScene = {
  view: Omit<Room, "entities"> & { readonly entities: readonly Thing[] };
  lighting: { light: "dark" | "lantern" | "daylight"; burning?: readonly string[] };
  carried: Thing[];
  residents: ReadonlySet<string>;
  shown: ReadonlyMap<string, Thing>;
};

type Read = Pick<Look, "state" | "view" | "sight">;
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
  const inventory = new Map<string, Thing>();
  // Reach yields parents before children. A discoverable but still unknown parent
  // hides its entire subtree, even if the child has no discovery rule.
  for (const [id, seen] of inView) {
    const parent = seen.entity.containment?.containerId;
    if (parent && (!visible || !shown.has(parent))) continue;
    if (dark && !seen.held) continue;
    const item = visitorItemById(policy, id);
    if (!item) continue;
    const view = visitorItem(policy, observer, item, !dark);
    if (!view || (seen.loose && !seen.held && !loose.has(view.id))) continue;
    const individual = view.id === visitorHandle(policy, item);
    const thing: Thing = visible ? view : { id: view.id, name: view.name, description: UNSEEN };
    if (visible && !policy.secretElements?.has(id)) {
      const fire = state.elements?.things[id]?.heat === "burning";
      if (item.light || fire) thing.lit = fire || burning.has(id);
    }
    if (individual && isCharacter(seen.entity)) residents.add(view.id);
    shown.set(id, thing);
  }
  // Collapse groups separately at each public placement, in pack order.
  for (const item of visitorItemsOf(policy, shown.keys())) {
    const thing = shown.get(item.id)!;
    const seen = inView.get(item.id)!;
    const parent = seen.entity.containment?.containerId;
    const holder = parent && shown.get(parent);
    const key = seen.held ? thing.id : JSON.stringify([thing.id, holder?.id]);
    const entries = seen.held ? inventory : placements;
    const existing = entries.get(key);
    if (existing) {
      if (thing.lit !== undefined) existing.lit ||= thing.lit;
      continue;
    }
    const entry = seen.loose && !seen.held ? loose.get(thing.id)! : thing;
    entries.set(key, {
      ...entry,
      ...(thing.lit !== undefined && { lit: thing.lit }),
      ...(holder && { container: { id: holder.id, name: holder.name } }),
    });
  }

  const carried = visitorInventory(possessions, observer.personaId).flatMap((id) => {
    const item = shown.get(id);
    if (!item || !inventory.has(item.id)) return [];
    const entry = inventory.get(item.id)!;
    inventory.delete(item.id);
    return [entry];
  });
  // Inventory itself lists handles only. Include visible carried lights alongside room fires.
  const flames = new Set<string>();
  for (const thing of shown.values()) if (thing.lit) flames.add(thing.id);
  const scene: LivingScene = {
    view: { ...base, entities: [...placements.values()] },
    lighting: { light, ...(flames.size && { burning: [...flames] }) },
    carried,
    residents,
    shown,
  };
  scenes.set(read, scene);
  return scene;
}
