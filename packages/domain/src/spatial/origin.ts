// package-export: *

import type { Anchor, AnchorGraph } from "./anchors.js";
import { expectedCrossings, type MovementRecord, movementLegs } from "./movement.js";
import type { portalSides } from "./portal.js";
import { sameCoordinates } from "./reduce.js";

type Sides = NonNullable<ReturnType<typeof portalSides>>;

export function separated(sides: Sides, from: Anchor, to: Anchor): boolean {
  const near = sides.side(from.anchorId);
  const far = sides.side(to.anchorId);
  return near !== far && (sides.guarded.has(near) || sides.guarded.has(far));
}

/** A point on a walk cannot switch guarded sides just by approaching or touching another anchor. */
export function walkingOrigin(
  graph: AnchorGraph,
  sides: Sides,
  from: readonly bigint[],
  movement: MovementRecord | undefined,
  time: bigint,
): Anchor {
  if (
    !movement ||
    movement.frameId !== graph.frameId ||
    movement.frameVersion !== graph.frameVersion
  )
    return sides.attach(from);
  const reached = lastAnchorReached(graph, movement, time);
  // A separated route visits its near anchor before crossing. A direct pose walk stays
  // on the goal's side, even when a replacement starts closer to a different side.
  const attached = sides.attach(from, reached);
  const recorded =
    movement.anchorPath.length === 0
      ? sides.attach(movement.segment.waypoints.at(-1)!)
      : (graph.anchors.find((anchor) => anchor.anchorId === (reached ?? movement.anchorPath[0])) ??
        // A path in another graph gives no evidence of a crossing in this one.
        sides.attach(movement.segment.waypoints[0]!));
  return separated(sides, recorded, attached) ? recorded : attached;
}

/**
 * The last anchor of the recorded anchor path a movement had reached by `time`, or, once it has
 * crossed a portal on a hop it has not finished, the anchor it crossed to; undefined when it
 * reached none.
 */
function lastAnchorReached(
  graph: AnchorGraph,
  movement: MovementRecord | undefined,
  time: bigint,
): string | undefined {
  if (movement === undefined) return undefined;
  const until = movement.endedAt !== undefined && movement.endedAt < time ? movement.endedAt : time;
  const steps = movement.portalSteps ?? [];
  const crossed = expectedCrossings({ ...movement, portalSteps: steps }, []);
  let reached: string | undefined;
  for (const [index, leg] of movementLegs(movement.segment).entries()) {
    if (leg.end > until) {
      const hop = steps.findIndex((step) => step.waypoint === index + 1);
      if (hop >= 0 && crossed[hop]!.time <= until) reached = steps[hop]!.to;
      break;
    }
    reached =
      movement.anchorPath.find((id) =>
        graph.anchors.some(
          (anchor) => anchor.anchorId === id && sameCoordinates(anchor.coordinates, leg.to),
        ),
      ) ?? reached;
  }
  return reached;
}
