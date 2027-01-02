import type { SpaceId, SpatialFrameId } from "@clockgrove/contracts";
import {
  clearExposure,
  relocated,
  type VisitorBody,
  type WorldState,
  waterSensitiveLight,
  withContents,
} from "@clockgrove/domain";
import { extinguishCarried } from "../elements.js";
import { withPlacedBody } from "./bodies.js";
import type { VisitorMap } from "./map.js";

export function fallPossessions(
  state: WorldState,
  body: VisitorBody,
  drop: "all" | readonly string[],
) {
  const roots = state.entities
    .filter(
      (item) =>
        item.spaceId === body.spaceId &&
        item.heldBy?.kind === "persona" &&
        item.heldBy.personaId === body.personaId,
    )
    .map((item) => item.objectId);
  const carried = withContents(state.entities, roots);
  const dropped =
    drop === "all"
      ? carried
      : withContents(
          state.entities,
          drop.filter((id) => carried.has(id)),
        );
  return { roots, carried, dropped };
}

/** The fall and the return are one transition. Only holdings here belong to this body. */
export function recoverPlayer(
  state: WorldState,
  body: VisitorBody,
  rule: NonNullable<NonNullable<VisitorMap["playerNeeds"]>["setback"]>,
  frameId: SpatialFrameId,
  departing: boolean,
): WorldState | undefined {
  if (!body.needs || !body.spaceId) return;
  // Only the destination owner can place the recovered body and its cargo there.
  const spaceId = departing ? body.spaceId : (rule.wakeSpaceId as SpaceId);
  const { roots, carried, dropped } = fallPossessions(state, body, rule.drop);
  const keep = roots.filter((id) => !dropped.has(id));
  const elements =
    rule.extinguish && state.elements ? extinguishCarried(state.elements, carried) : state.elements;
  let changed = elements !== state.elements;
  // Cut only edges across the split, before relocation follows the retained contents.
  const split = state.entities.map((item) => {
    if (!carried.has(item.objectId)) return item;
    const drop = dropped.has(item.objectId);
    const out = rule.extinguish && waterSensitiveLight(item);
    if (!drop && !out) return item;
    const { heldBy, burning, light, ...rest } = item;
    const { containment } = item;
    if (drop && containment?.containerId && !dropped.has(containment.containerId)) {
      const { containerId: _, ...loose } = containment;
      rest.containment = loose;
    }
    changed = true;
    return {
      ...rest,
      ...(!drop && heldBy && { heldBy }),
      ...(!out && burning && { burning, ...(light && { light }) }),
    };
  });
  const entities =
    keep.length && spaceId !== body.spaceId
      ? relocated({ entities: split, spatialFrames: state.spatialFrames }, keep, {
          spaceId,
          frameId,
        })
      : split;
  if (!entities) return;
  changed ||= entities !== split;
  const { standing, ...rest } = body;
  const turn =
    1 +
    (state.visitors ?? []).reduce(
      (n, v) => (v.personaId === body.personaId ? Math.max(n, v.turn) : n),
      0,
    );
  return withPlacedBody(
    {
      ...state,
      ...(elements && { elements }),
      entities,
      revision: changed ? state.revision + 1n : state.revision,
    },
    {
      ...rest,
      spaceId,
      turn,
      ...(body.spaceId !== spaceId && { moves: (body.moves ?? 0) + 1 }),
      needs: { ...clearExposure(body.needs), health: 10000 - rule.healthCost, healthRemainder: 0n },
    },
  );
}
