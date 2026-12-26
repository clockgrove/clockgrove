import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { findEntity, type WorldEntity, type WorldState, withEntities } from "@clockgrove/domain";
import {
  type DamageChange,
  type DamageEffects,
  type DamageLight,
  replayDamage,
  type VisitorMap,
  visitorDark,
} from "@clockgrove/kernel";

export interface DamageNotice extends DamageLight {
  readonly change: DamageChange;
  readonly cascade?: readonly unknown[];
  readonly prior: readonly unknown[];
}

/** Light and the origin room can change when a support goes. Preserve both for catch-up. */
export function damageNotices(
  map: VisitorMap,
  before: WorldState,
  after: WorldState,
  changes: readonly DamageChange[],
): DamageNotice[] {
  return changes.flatMap((change) => {
    if (change.to !== "fallen" && change.to !== "broken") return [];
    const {
      objectId,
      archetypeId,
      pose,
      spaceId: origin,
      containment,
    } = findEntity(before.entities, change.objectId)!;
    return [
      {
        change,
        prior: encodeCanonicalNode({
          objectId,
          archetypeId,
          pose,
          spaceId: origin,
          ...(containment && { containment }),
        }),
        origin,
        originLit: !visitorDark(map, origin, before),
        lit: !visitorDark(map, change.spaceId, after),
      },
    ];
  });
}

export const recordedDamage = (effects: DamageEffects) => encodeCanonicalNode(effects);
export function applyDamage(before: WorldState, state: WorldState, record: readonly unknown[]) {
  return replayDamage(before, state, decodeCanonicalNode(record) as DamageEffects);
}

/** A broken target has already gone when the journal reaches its sound. */
export function beforeDamage(state: WorldState, notice: Pick<DamageNotice, "prior">) {
  const prior = decodeCanonicalNode(notice.prior) as WorldEntity;
  return { ...state, entities: withEntities(state.entities, [[prior.objectId, prior]]) };
}
