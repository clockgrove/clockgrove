// package-export: *

import { freshPrints, returnExit, type Track, type WorldState } from "@clockgrove/domain";
import type { VisitorTransition } from "./knowledge.js";
import { type CarryingMap, VISITOR_BODY_KIND, visitorFact } from "./loads.js";

export function walkMarks(
  policy: CarryingMap,
  state: WorldState,
  move: Extract<VisitorTransition, { kind: "moved" }>,
  body = VISITOR_BODY_KIND,
  inventory: readonly string[] = [],
) {
  if (
    policy.carrying &&
    inventory.some((id) => {
      const propulsion = visitorFact(policy, id, "propulsion");
      return propulsion && propulsion !== "pull";
    })
  )
    return {};
  const height = visitorFact(policy, body, "height");
  const tracks: Track[] = [];
  function mark(spaceId: string, direction: Track["direction"], exit?: string) {
    if (visitorFact(policy, spaceId, "footing") !== "soft") return;
    const sky = visitorFact(policy, spaceId, "sky");
    if (sky === "rain" || (sky !== "covered" && state.weather.rainIntensity > 0)) return;
    tracks.push({
      spaceId,
      direction,
      ...(exit && { exit }),
      ...(sky === "covered" && { covered: true as const }),
      size: height === "tall" ? "large" : height === "short" ? "small" : "medium",
    });
  }
  if (!move.crossing || move.crossing === "departs") mark(move.fromSpaceId, "toward", move.exit);
  if (move.crossing !== "departs" && (move.crossing || move.spaceId !== move.fromSpaceId))
    mark(move.spaceId, "from", returnExit(policy.spaces, move.fromSpaceId, move.exit));
  return tracks.length ? { tracks } : {};
}

export function describePrints(state: WorldState, spaceId: string) {
  const print = freshPrints(state).find((item) => item.spaceId === spaceId);
  if (!print) return "";
  const way = print.exit ? print.direction + " " + print.exit : "inward";
  return ` A trail of ${print.size} footprints leads ${way}.`;
}
