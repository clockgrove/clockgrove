import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { findEntity, type WorldState } from "@clockgrove/domain";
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
    const origin = findEntity(before.entities, change.objectId)?.spaceId ?? change.spaceId;
    return [
      {
        change,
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
