import type { SpaceId } from "@clockgrove/contracts";
import { visitorNameKey } from "@clockgrove/domain";
import { discovered, type VisitorObserver } from "./knowledge.js";
import { visitorRoomSight } from "./light.js";
import type { VisitorMap } from "./map.js";
import type { MobilityState } from "./possessions.js";
import { visitorInView } from "./reach.js";
import { visitorSpace } from "./rooms.js";
import { issuedVisitorHandle, visitorHandle, visitorItem, visitorItemsOf } from "./things.js";

type Named = { readonly id: unknown; readonly name: unknown; readonly original?: string };

/** Exact public spellings take precedence over a shorter noun such as “stone”. */
// package-export
export function visitorMatches<T extends Named>(choices: readonly T[], word: string): T[] {
  const key = visitorNameKey(word);
  const exact = choices.filter(
    ({ id, name, original }) =>
      id === word ||
      original === word ||
      (typeof name === "string" && visitorNameKey(name) === key),
  );
  return exact.length || !key
    ? exact
    : choices.filter(
        ({ name }) => typeof name === "string" && visitorNameKey(name).endsWith(" " + key),
      );
}

/** The question and the handles to use when repeating an ambiguous act. */
// package-export
export function visitorQuestion(choices: readonly Named[]) {
  return {
    code: "unavailable",
    reason:
      "Which one? " + choices.map(({ name, id }) => name + " (" + id + ")").join(" or ") + "?",
  };
}

/**
 * The names one living visitor can use now. Keep colliding original IDs as ambiguous
 * inputs, but project a distinct handle through every reader of this map.
 */
// package-export
export function visitorNames<P extends VisitorMap>(
  policy: P,
  current: MobilityState,
  visitor: VisitorObserver,
  spaceId: SpaceId,
) {
  const local = visitorInView(policy, current, visitor, spaceId);
  const {
    sightless,
    dark,
    visible: lit,
  } = visitorRoomSight(policy, spaceId, current.state, visitor.senses);
  const names = new Map<string, Set<string>>();
  const remember = (word: string, id: string) => {
    const ids = names.get(word) ?? new Set<string>();
    ids.add(id);
    names.set(word, ids);
  };
  // A visible room also participates in examination. Its name can coincide
  // with a thing's handle even when the pack gave every thing a distinct id.
  const room = lit && visitorSpace(policy, spaceId);
  if (room && typeof room.name === "string") remember(visitorNameKey(room.name), spaceId);
  const items = visitorItemsOf(policy, local?.keys() ?? []).flatMap((item) => {
    const { entity, held, loose } = local!.get(item.id)!;
    const parent = entity.containment?.containerId;
    const lamp =
      !sightless &&
      dark &&
      parent &&
      item.light &&
      !item.group &&
      !policy.secretElements?.has(item.id);
    if (
      !lamp &&
      ((!lit && parent) ||
        (!sightless && dark && !held) ||
        (sightless && loose && !held && !discovered(visitor, item.id)))
    )
      return [];
    const view = visitorItem(policy, visitor, item, lit, entity);
    if (!view) return [];
    remember(view.id, item.id);
    remember(visitorNameKey(view.name), item.id);
    if (view.id !== visitorHandle(policy, item)) return [];
    return [{ item, held, entity, id: view.id, name: view.name }];
  });
  const handles = new Map<string, string>();
  const choices = items.map(({ item, id, name, held, entity }) => {
    const collides = [id, visitorNameKey(id)].some((key) => {
      const ids = names.get(key);
      return ids && (ids.size > 1 || !ids.has(item.id));
    });
    let handle: string = id;
    if (collides) {
      const base = issuedVisitorHandle(policy, item);
      handle = base;
      for (let n = 1; names.has(handle); n++) handle = base + "-" + n;
      remember(handle, item.id);
      handles.set(item.id, handle);
    }
    return { id: handle, name, original: id, held, entity };
  });
  return { policy: handles.size ? { ...policy, handles } : policy, choices };
}
