import type { ObjectId, SpaceId } from "@clockgrove/contracts";
import {
  findEntity,
  samePerson,
  type VisitorIdentity,
  visitorKey,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { isAsh } from "./ash.js";
import { sensesOf, visitorsOf } from "./bodies.js";
import { visitorDark } from "./light.js";
import { fitDenial } from "./loads.js";
import type { VisitorMap } from "./map.js";
import type { InstalledMap, MobilityAction, MobilityState } from "./possessions.js";
import { visitorInView } from "./reach.js";
import { visitorHandle, visitorItem, visitorItemById } from "./things.js";

type Observer = VisitorIdentity & { readonly spaceId: SpaceId };

export function sharedGamesOf(policy: VisitorMap, state: WorldState, who: Observer) {
  return (
    state.games?.open.filter(
      (game) =>
        policy.games?.some((d) => d.id === game.game && d.players.max > 1) &&
        game.players.some((player) => player.status === "playing" && samePerson(player, who)),
    ) ?? []
  );
}

// Take evidence before movement. Each enclosed item needs its own line of sight.
// package-export
export function recallWitnesses(
  policy: VisitorMap,
  current: MobilityState,
  who: Observer,
  action: Exclude<MobilityAction, { kind: "crossSpace" }>,
  mayStartSharedGame = false,
  inside = false,
) {
  const { objectId } = action;
  const { state } = current;
  if (action.kind === "drop" || (action.kind === "give" && action.recipient.kind === "character"))
    return;
  const games = sharedGamesOf(policy, state, who);
  if (!games.length && !mayStartSharedGame) return;
  const thing = findEntity(state.entities, objectId);
  if (!thing) return;
  const item = visitorItemById(policy, objectId);
  if (!item) return;
  const visitors = visitorsOf(state);
  const recipient =
    action.kind === "give" && action.recipient.kind === "persona"
      ? action.recipient.personaId
      : undefined;
  const seen = new Set<string>();
  for (const body of visitors.all()) {
    // Event starts seat players after movement. Keep local evidence now and
    // let recallChoices check the actual seats before permitting a return.
    if (
      !(mayStartSharedGame && body.spaceId === who.spaceId) &&
      !games.some((g) => g.players.some((p) => samePerson(body, p)))
    )
      continue;
    const key = visitorKey(body);
    if (
      thing.carriage?.witnesses?.includes(key) ||
      (!inside &&
        (samePerson(who, body) || (recipient === body.personaId && body.spaceId === who.spaceId)))
    )
      seen.add(key);
    else if (body.spaceId === who.spaceId) {
      const senses = sensesOf(visitors, body);
      const lit = !visitorDark(policy, body.spaceId, state, senses);
      if (
        (lit || item.discoverBy) &&
        visitorItem(policy, { ...body, senses }, item, lit)?.id === visitorHandle(policy, item) &&
        visitorInView(policy, current, { ...body, senses }, body.spaceId)?.has(objectId)
      )
        seen.add(key);
    }
  }
  return [...seen];
}

export function loose(
  entities: Map<string, WorldEntity>,
  thing: WorldEntity,
  moving?: ReadonlySet<string>,
) {
  for (let at: WorldEntity | undefined = thing; at; ) {
    if (at.heldBy || moving?.has(at.objectId)) return false;
    const parent: ObjectId | undefined = at.containment?.containerId;
    if (!parent) return true;
    at = entities.get(parent);
  }
  return false;
}

export function recallPlacement(
  policy: InstalledMap,
  state: WorldState,
  thing: WorldEntity,
  moving: ReadonlySet<string>,
) {
  const { objectId } = thing;
  const home = thing.carriage!;
  const entities = new Map<string, WorldEntity>(state.entities.map((t) => [t.objectId, t]));
  const box = home.containerId && entities.get(home.containerId);
  const fits =
    box?.containment &&
    box.spaceId === home.spaceId &&
    !isAsh(state, box.objectId) &&
    loose(entities, box, moving) &&
    state.entities.filter(
      (t) => t.containment?.containerId === box.objectId && t.objectId !== objectId,
    ).length < box.containment.capacity &&
    !(policy.carrying && fitDenial(policy, state, objectId, box.objectId));
  const fact = { kind: "recalled" as const, objectId, ...(fits && { containerId: box.objectId }) };
  return fact;
}
