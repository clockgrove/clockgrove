import type { SpaceId, SpatialFrameId } from "@clockgrove/contracts";
import {
  clearExposure,
  relocated,
  type VisitorBody,
  type WorldState,
  withContents,
} from "@clockgrove/domain";
import { withPlacedBody } from "./bodies.js";
import type { VisitorMap } from "./map.js";

/** The fall and the return are one transition. Only holdings here belong to this body. */
export function recoverPlayer(
  state: WorldState,
  body: VisitorBody,
  rule: NonNullable<NonNullable<VisitorMap["playerNeeds"]>["setback"]>,
  frameId: SpatialFrameId,
): WorldState | undefined {
  if (!body.needs || !body.spaceId) return;
  const spaceId = rule.wakeSpaceId as SpaceId;
  const selected = rule.drop === "all" ? undefined : new Set(rule.drop);
  const drop = new Set<string>();
  const keep = new Set<string>();
  for (const item of state.entities) {
    if (
      item.spaceId !== body.spaceId ||
      item.heldBy?.kind !== "persona" ||
      item.heldBy.personaId !== body.personaId
    )
      continue;
    if (!selected || selected.has(item.objectId)) drop.add(item.objectId);
    else keep.add(item.objectId);
  }
  const carried = rule.extinguish && withContents(state.entities, [...drop, ...keep]);
  const moved =
    keep.size && spaceId !== body.spaceId
      ? relocated(state, keep, { spaceId, frameId })
      : state.entities;
  if (!moved) return;
  let changed = moved !== state.entities;
  const entities = moved.map((item) => {
    const dropped = drop.has(item.objectId);
    const out = item.burning && carried && carried.has(item.objectId);
    if (!dropped && !out) return item;
    changed = true;
    const { heldBy, burning, ...rest } = item;
    return { ...rest, ...(!dropped && heldBy && { heldBy }), ...(!out && burning && { burning }) };
  });
  const { standing, coverId, ...rest } = body;
  const turn =
    1 +
    (state.visitors ?? []).reduce(
      (n, v) => (v.personaId === body.personaId ? Math.max(n, v.turn) : n),
      0,
    );
  return withPlacedBody(
    { ...state, entities, revision: changed ? state.revision + 1n : state.revision },
    {
      ...rest,
      spaceId,
      turn,
      ...(body.spaceId !== spaceId && { moves: (body.moves ?? 0) + 1 }),
      needs: { ...clearExposure(body.needs), health: 10000 - rule.healthCost, healthRemainder: 0n },
    },
  );
}
