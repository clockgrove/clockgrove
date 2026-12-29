// package-export: *

import { decodeOpaqueId, type ObjectId, type SpaceId } from "@clockgrove/contracts";
import type { VisitedPlace, VisitorIdentity, WorldEntity, WorldState } from "@clockgrove/domain";
import type { LiveWorld } from "../live-world/world-rows.js";
import { describeAmount } from "./amounts.js";
import { sensesOf, visitorsOf } from "./bodies.js";
import { canCount, visitorBodySenses } from "./body-senses.js";
import { commonsVisitorMap } from "./commons-map.js";
import { describeCondition, visitorCondition } from "./condition.js";
import { describeHold, livingDoor, thingFasteningHold } from "./fastenings.js";
import { describePrints } from "./footprints.js";
import { knownTo } from "./know-how.js";
import { discovered, type VisitorObserver } from "./knowledge.js";
import { litFrom, visitorDark } from "./light.js";
import type { Description, VisitorMap } from "./map.js";
import type { Possession } from "./possessions.js";
import { type HolderLookup, visitorInView } from "./reach.js";
import {
  entryDenial,
  notJoined,
  remembersVisitorExit,
  unknownSpace,
  type VisitorRefusal,
  visitorSpace,
} from "./rooms.js";
import {
  indexedItems,
  knownVisitorItem,
  nameReading,
  visitorHandle,
  visitorItem,
} from "./things.js";

type Look =
  | VisitorRefusal
  | {
      readonly ok: true;
      readonly spaceId: SpaceId;
      readonly name: string;
      readonly proper?: true;
      readonly article?: string;
      readonly description: string;
      readonly exits: readonly {
        readonly name: string;
        readonly to?: SpaceId;
        readonly destination?: string;
        readonly destinationProper?: true;
        readonly destinationArticle?: string;
      }[];
      readonly entities: readonly (Description & {
        readonly id: ObjectId;
        readonly damageEventId?: string;
      })[];
    };

/** What stands for a description in the look of a visitor whose body has no sight. */
export const UNSEEN = "You cannot see it.";

/** Whether a map's visitors' bodies have no sight. */
export const isSightless = (policy: Pick<VisitorMap, "bodySenses">): boolean =>
  !visitorBodySenses(policy).includes("sight");

/** What sight tells this visitor here, before any one act selects a sense. */
export function visitorRoomSight(
  policy: VisitorMap,
  spaceId: string,
  state: WorldState,
  senses?: VisitorObserver["senses"],
) {
  const sightless = isSightless(policy);
  const visible = !sightless && !visitorDark(policy, spaceId, state, senses);
  return { sightless, visible, unseenName: sightless ? "Somewhere" : "Darkness" };
}

/** Only ways marked by light or learned by crossing can be found without seeing the room. */
export function knownWays(
  policy: VisitorMap,
  room: VisitorMap["spaces"][number],
  visitor: VisitorObserver | undefined,
  visible: boolean,
) {
  if (visible) return room.exits;
  const sight = !isSightless(policy);
  return room.exits.filter(
    (exit) => (sight && exit.lit) || (visitor && remembersVisitorExit(policy, visitor, room, exit)),
  );
}

/** A sightless body may still try a familiar way. These acts do not give the body sight. */
export function waysToTry(
  policy: VisitorMap,
  view: Extract<Look, { ok: true }>,
  visitor: VisitorObserver,
  visible: boolean,
) {
  if (visible || (!isSightless(policy) && visitor.senses.places)) return view.exits;
  const room = visitorSpace(policy, view.spaceId);
  return room ? knownWays(policy, room, visitor, visible).map(({ name }) => ({ name })) : [];
}

/** Record each end against the light and the visitor's own ways at that instant. */
export function observedMove(
  policy: VisitorMap,
  visitor: VisitorIdentity,
  before: WorldState,
  after: WorldState,
  from: SpaceId | null,
  to: SpaceId | null,
  senses?: VisitorObserver["senses"],
) {
  function observe(world: WorldState, id: SpaceId | null) {
    if (!id) return [];
    const { personaId } = visitor;
    const local = commonsVisitorMap(policy, world.commons, personaId, world.simulationTime, id);
    const place = observedPlace(local, id, world, {
      personaId,
      senses: senses ?? sensesOf(visitorsOf(world), visitor),
    });
    return place ? [place] : [];
  }
  return [...observe(before, from), ...observe(after, to)];
}

export function observedPlace(
  policy: VisitorMap,
  spaceId: SpaceId,
  state: WorldState,
  visitor: VisitorObserver,
): VisitedPlace | undefined {
  const room = visitorSpace(policy, spaceId);
  if (!room || room.denyEntry !== undefined) return;
  const { visible, unseenName } = visitorRoomSight(policy, spaceId, state, visitor.senses);
  const dark = !visible;
  const prior = dark
    ? visitor.senses.places?.find((place) => place.spaceId === spaceId)
    : undefined;
  const exits = new Map(prior ? prior.exits.map((exit) => [exit.name, exit]) : []);
  for (const { name, to } of knownWays(policy, room, visitor, visible))
    exits.set(name, { name, to });
  const title = dark ? prior : room;
  return {
    spaceId,
    name: title?.name ?? unseenName,
    ...(title?.proper && { proper: title.proper }),
    ...(title?.article !== undefined && { article: title.article }),
    light: dark ? "dark" : room.dark ? "lantern" : "daylight",
    exits: [...exits.values()],
  };
}

/** Project only public local descriptions in pack order from the current timeline state. */
export function lookAsVisitor(
  policy: VisitorMap,
  anchor: SpaceId | null,
  state: WorldState,
  possessions: readonly Possession[] = [],
  visitor?: VisitorObserver,
): Look {
  return look(policy, anchor, state, possessions, undefined, visitor);
}

function look(
  policy: VisitorMap,
  anchor: SpaceId | null,
  state: WorldState,
  possessions: readonly Possession[],
  holders: HolderLookup | undefined,
  visitor: VisitorObserver | undefined,
  prepared?: ReturnType<typeof indexedItems>,
): Look {
  if (anchor === null) return notJoined;
  const current = visitorSpace(policy, anchor);
  if (!current) return unknownSpace;
  if (current.denyEntry !== undefined) return entryDenial(current.denyEntry);
  const {
    sightless,
    visible: sees,
    unseenName,
  } = visitorRoomSight(policy, anchor, state, visitor?.senses);
  const memory = new Map(visitor?.senses.places?.map((place) => [place.spaceId, place]));
  if (!sightless && !sees)
    return {
      ok: true,
      spaceId: anchor,
      name: unseenName,
      description: "It is too dark to see.",
      exits: !visitor?.senses.places
        ? []
        : knownWays(policy, current, visitor, sees).map((exit) => {
            const destination = memory.get(exit.to);
            if (!destination || !remembersVisitorExit(policy, visitor, current, exit))
              return { name: exit.name };
            return {
              name: exit.name,
              to: decodeOpaqueId(exit.to, "SpaceId"),
              destination: destination.name,
              ...(destination.proper && { destinationProper: destination.proper }),
              ...(destination.article !== undefined && { destinationArticle: destination.article }),
            };
          }),
      entities: [],
    };
  const visited = new Set<string>([anchor]);
  if (visitor) {
    for (const crossing of visitor.senses.crossings) {
      if (crossing.personaId !== visitor.personaId) continue;
      visited.add(crossing.fromSpaceId);
      visited.add(crossing.spaceId);
    }
  }
  const lessons =
    visitor && current.exits.some((exit) => exit.destinationLesson)
      ? new Set(
          knownTo(policy, state, { kind: "persona", personaId: visitor.personaId }).map(
            ({ id }) => id,
          ),
        )
      : undefined;
  const groups = new Set<string>();
  const local = new Map<string, WorldEntity>();
  const items = prepared ?? indexedItems(policy);
  const visible = visitorInView(
    policy,
    { state, possessions },
    visitor,
    anchor,
    holders,
    !sightless && items.hides,
  );
  for (const [id, seen] of visible ?? [])
    if (
      seen.carriedOpenly
        ? items.itemsOf(id)[0]?.discoverBy
        : seen.loose && !seen.held && (!sightless || discovered(visitor, id))
    )
      local.set(id, seen.entity);
  const named = (view: { name: string; article?: string }) =>
    view.article ? `${view.article} ${view.name}` : view.name;
  const nameOf = (id: string) => {
    const item = visible?.has(id) && items.itemsOf(id)[0];
    const known = item && knownVisitorItem(policy, visitor, item);
    return known ? named(known) : "something";
  };
  const bars = new Map(state.fastenings?.bars?.map((b) => [b.targetId, b.objectId]));
  return {
    ok: true,
    spaceId: anchor,
    name: sees ? current.name : unseenName,
    ...(!sightless && nameReading(current)),
    description: sightless
      ? "You cannot see."
      : current.description +
        describePrints(state, anchor) +
        current.exits
          .map(({ name }) =>
            describeHold(livingDoor(policy, state, anchor, name), "the way " + name, nameOf),
          )
          .join(""),
    exits: sightless
      ? []
      : current.exits.map(({ name, to, showsDestination, destinationLesson }) => {
          if (
            !showsDestination &&
            !memory.has(to) &&
            !visited.has(to) &&
            !(destinationLesson && lessons?.has(destinationLesson))
          )
            return { name };
          const remembered = memory.get(to);
          const destination =
            remembered && !showsDestination && to !== anchor
              ? remembered
              : visitorSpace(policy, to)!;
          const { proper, article } = destination;
          return {
            name,
            to: decodeOpaqueId(to, "SpaceId"),
            destination: destination.name,
            ...(proper && { destinationProper: proper }),
            ...(article !== undefined && { destinationArticle: article }),
          };
        }),
    // Only the items describing the things here, in pack order.
    entities: items.inPackOrder(local.keys()).flatMap((item) => {
      const entity = local.get(item.id)!;
      const view = visitorItem(
        policy,
        visitor,
        item,
        !sightless,
        entity,
        visible?.get(item.id)?.carriedOpenly,
      );
      if (!view) return [];
      if (item.group && view.id !== visitorHandle(policy, item)) {
        if (groups.has(item.group)) return [];
        groups.add(item.group);
        return [view];
      }
      // A made amount’s article can reveal a count. Keep only its proper name without sight.
      if (sightless)
        return [
          {
            id: view.id,
            name: view.name,
            ...(entity.made ? item.proper && { proper: true as const } : nameReading(item)),
            description:
              UNSEEN + (canCount(policy, entity, false) ? describeAmount(policy, entity) : ""),
          },
        ];
      const status = visitorCondition(policy, state, entity);
      if (status.ash) return [{ ...view, description: status.ash }];
      const { condition, injury } = status;
      return [
        {
          ...view,
          description:
            describeCondition(view.description + describeAmount(policy, entity), status) +
            describeHold(
              thingFasteningHold(policy.fastenings ?? [], state.fastenings ?? {}, item.id, state),
              named(view),
              nameOf,
            ) +
            (bars.has(item.id) ? ` It is barred by ${nameOf(bars.get(item.id)!)}.` : ""),
          ...(!injury &&
            condition?.damageEventId && {
              damageEventId: condition.damageEventId,
            }),
        },
      ];
    }),
  };
}

/**
 * The spaces a look from `anchor` reads: the anchor and, when the pack makes it dark, every space
 * whose flames light it. Things anywhere else cannot change what the look sees.
 */
export function lookSpaces(policy: VisitorMap, anchor: SpaceId): readonly string[] {
  const sources = litFrom(policy, anchor);
  return sources ? [anchor, ...sources.filter((id) => id !== anchor)] : [anchor];
}

/**
 * `lookAsVisitor` on a live world, reading only the rows of the spaces the look sees (#1964), with
 * `holders`, the lookup from thing to holder that the possessions' owner keeps, so the look reads
 * the holders of the things in view and no others. A world that cannot give that place is looked
 * at whole, with the same answer.
 */
export function lookAsVisitorOnLiveWorld(
  policy: VisitorMap,
  anchor: SpaceId | null,
  live: LiveWorld,
  holders: HolderLookup = new Map(),
  visitor?: VisitorObserver,
): Look {
  if (anchor === null) return notJoined;
  const items = indexedItems(policy);
  const place = live.place({
    spaces: lookSpaces(policy, anchor),
    fastenings: policy.fastenings,
    ...(items.hides && {
      personas: live.visitors.standing(anchor).map((body) => body.personaId),
    }),
  });
  if (place === undefined) return look(policy, anchor, live.state, [], holders, visitor, items);
  try {
    return look(policy, anchor, place.state, [], holders, visitor, items);
  } finally {
    place.release();
  }
}
