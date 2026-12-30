import type { SpaceId } from "@clockgrove/contracts";
import type { GameCondition, GameDeclaration, GamePlayer } from "@clockgrove/domain";
import { discoveries, type VisitorObserver } from "./knowledge.js";
import { visitorRoomSight } from "./light.js";
import type { VisitorMap } from "./map.js";
import type { MobilityState } from "./possessions.js";
import { visitorInView } from "./reach.js";
import { visitorSpace } from "./rooms.js";
import { identifiableItem, visitorItemById } from "./things.js";

export interface HintSight {
  policy: VisitorMap;
  current: MobilityState;
  observer: VisitorObserver;
  anchor: SpaceId | null;
}

/** Use identities, even for a nudge that names none of its prerequisites. */
export function perceivedGoal(
  game: GameDeclaration,
  player: GamePlayer,
  point: string,
  sight?: HintSight,
) {
  if (!sight?.anchor || sight.observer.personaId !== player.personaId) return false;
  const { policy, current, observer, anchor } = sight;
  const { personaId, senses } = observer;
  const places = new Set<string>([anchor]);
  for (const crossing of senses.crossings) {
    if (crossing.personaId !== personaId) continue;
    if (crossing.crossing !== "arrives") places.add(crossing.fromSpaceId);
    if (crossing.crossing !== "departs" && crossing.crossing !== "returns")
      places.add(crossing.spaceId);
  }
  const known = new Set(discoveries(observer));
  const { sightless, visible: lit } = visitorRoomSight(policy, anchor, current.state, senses);
  // Going somewhere builds on the way there, not on having been there.
  const reachable = new Set(places);
  for (const exit of visitorSpace(policy, anchor)?.exits ?? [])
    if (lit || (!sightless && exit.lit)) reachable.add(exit.to);
  const shown = new Set<string>();
  for (const [id, { held, entity }] of visitorInView(policy, current, observer, anchor) ?? []) {
    if (!lit && !held) continue;
    const parent = entity.containment?.containerId;
    if (parent && !shown.has(parent)) continue;
    if (identifiableItem(policy, observer, id, lit, held)) {
      shown.add(id);
      known.add(id);
    }
  }
  const items = [...known].map((id) => visitorItemById(policy, id));
  const hasTool = (target: string, use: string) =>
    items.some((item) => item && item.id !== target && item.toolUses?.some((kind) => kind === use));
  const knowsSense = (sense: string) =>
    sense === "listen" || sense === "touch" || items.some((item) => item?.light);
  function perceived(c: GameCondition): boolean {
    switch (c.is) {
      case "all":
      case "any":
        // A single written line may refer to any branch.
        return c.of.every(perceived);
      case "not":
        return perceived(c.of);
      case "player-in":
        return reachable.has(c.space);
      case "thing-in":
      case "dropped":
        return known.has(c.thing) && (c.space === undefined || places.has(c.space));
      case "thing-inside":
        return known.has(c.thing) && known.has(c.container);
      case "thing-state":
      case "amount":
      case "player-holds":
        return known.has(c.thing);
      case "acted": {
        const rule = policy.uses?.find((rule) => rule.name === c.act);
        if (rule)
          return (
            (rule.spaceId ? places.has(rule.spaceId) : known.has(rule.targetId!)) &&
            (!rule.tools || rule.tools.some((tool) => known.has(tool)))
          );
        if (!c.thing) return (c.act !== "light" && c.act !== "extinguish") || knowsSense(c.act);
        return (
          known.has(c.thing) &&
          (!visitorItemById(policy, c.thing)?.visitorUses?.some((use) => use === c.act) ||
            hasTool(c.thing, c.act))
        );
      }
      case "sensed":
      case "sound-stopped":
      case "sound-returned": {
        if ("thing" in c) return known.has(c.thing);
        const source = policy.standingSounds?.find((s) => s.id === c.sound);
        return source?.entityId
          ? known.has(source.entityId)
          : !!source?.spaceId && places.has(source.spaceId);
      }
      case "tried": {
        const act = game.tests?.find((t) => t.id === c.test)?.act;
        if (!act) return false;
        switch (act.kind) {
          case "moved":
            return reachable.has(act.spaceId);
          case "pickup":
          case "drop":
            return known.has(act.objectId);
          case "put":
            return known.has(act.objectId) && known.has(act.containerId);
          case "use":
            return known.has(act.targetId) && hasTool(act.targetId, act.use);
          case "sensed":
            return knowsSense(act.sense);
          default:
            return false;
        }
      }
      case "earned":
        return player.awarded.includes(c.point);
      case "setting":
      case "elapsed":
      case "score":
        return true;
      default:
        return false;
    }
  }
  const goal = game.score?.points.find((p) => p.id === point);
  return !!goal && perceived(goal.when);
}
