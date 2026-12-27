import type { SpaceId } from "@clockgrove/contracts";
import {
  findEntity,
  goneTo,
  samePerson,
  type VisitorIdentity,
  visitorKey,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { sensesOf, visitorsOf } from "./bodies.js";
import { visitorDark } from "./light.js";
import type { VisitorMap } from "./map.js";
import type { MobilityAction, MobilityState } from "./possessions.js";
import { visitorInView } from "./reach.js";
import { visitorHandle, visitorItem } from "./things.js";

type Observer = VisitorIdentity & { readonly spaceId: SpaceId };

function gamesOf(state: WorldState, who: Observer) {
  return (
    state.games?.open.filter((game) =>
      game.players.some((player) => player.status === "playing" && samePerson(player, who)),
    ) ?? []
  );
}

// Keep the evidence from before a pickup. Once it is in another's hands the
// ordinary view deliberately stops naming it.
// package-export
export function recallRecord(
  policy: VisitorMap,
  current: MobilityState,
  who: Observer,
  action: Exclude<MobilityAction, { kind: "crossSpace" }>,
) {
  const { objectId } = action;
  const { state } = current;
  if (action.kind === "drop") return;
  const thing = findEntity(state.entities, objectId);
  if (!thing) return;
  if (
    action.kind === "recall" ||
    action.kind === "placeInContainer" ||
    (action.kind === "give" && action.recipient.kind === "character")
  ) {
    if (!thing.recall) return;
    const { carrier: _, ...base } = thing.recall;
    return base;
  }
  const games = gamesOf(state, who).filter((g) =>
    policy.games?.some((d) => d.id === g.game && d.players.max > 1),
  );
  if (!games.length) return;
  const item = policy.entities.find((item) => item.id === objectId);
  if (!item) return;
  const visitors = visitorsOf(state);
  const recipient =
    action.kind === "give" && action.recipient.kind === "persona"
      ? action.recipient.personaId
      : undefined;
  const seen = new Set<string>();
  for (const body of visitors.all()) {
    if (!games.some((g) => g.players.some((p) => samePerson(body, p)))) continue;
    const key = visitorKey(body);
    if (
      thing.recall?.seen.includes(key) ||
      samePerson(who, body) ||
      (recipient === body.personaId && body.spaceId === who.spaceId)
    )
      seen.add(key);
    else if (body.spaceId === who.spaceId) {
      const senses = sensesOf(visitors, body);
      const lit = !visitorDark(policy, body.spaceId, state, senses);
      if (
        (lit || item.discoverBy) &&
        visitorItem(policy, { ...body, senses }, item, lit)?.id === visitorHandle(policy, item) &&
        visitorInView(policy, current, body, body.spaceId)?.has(objectId)
      )
        seen.add(key);
    }
  }
  return {
    home: thing.recall?.home ?? who.spaceId,
    seen: [...seen],
    carrier: recipient ?? who.personaId,
  };
}

// package-export
export function recallChoices(policy: VisitorMap, state: WorldState, who: Observer) {
  if (who.spaceId !== policy.entrySpaceId) return [];
  const games = gamesOf(state, who).filter((g) => g.players.length > 1);
  if (!games.length) return [];
  const caller = visitorKey(who);
  const visitors = visitorsOf(state);
  const senses = sensesOf(visitors, who);
  return policy.entities.flatMap((item) => {
    const thing = findEntity(state.entities, item.id);
    const record = thing?.recall;
    if (!thing || !record || thing.containment?.containerId || !record.seen.includes(caller))
      return [];
    const view = visitorItem(policy, { ...who, senses }, item, false);
    if (!view || view.id !== visitorHandle(policy, item)) return [];
    const holder = thing.heldBy;
    const other = holder ? holder.kind === "persona" && holder.personaId : record.carrier;
    if (
      !other ||
      other === who.personaId ||
      !games.some((g) => g.players.some((p) => p.personaId === other))
    )
      return [];
    const present = visitors.using(other).some((body) => body.spaceId !== null);
    if (present !== !!holder || (holder && record.carrier !== other)) return [];
    return [{ id: view.id, name: view.name, objectId: thing.objectId }];
  });
}

// Replay uses the very same frame and moves the whole subtree together.
// package-export
export function recalledThing(
  state: WorldState,
  entity: WorldEntity,
  home: SpaceId,
  frameId: string,
) {
  const frame = state.spatialFrames.find((frame) => frame.frameId === frameId);
  if (!frame) throw new TypeError("Missing recall frame");
  return goneTo(entity, home, {
    frameId: frame.frameId,
    frameVersion: frame.version,
    coordinates: frame.origin,
  });
}
