import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { findEntity, type WorldEntity, type WorldState, withEntities } from "@clockgrove/domain";
import {
  bodyLimits,
  type DamageChange,
  type DamageEffects,
  type DamageLight,
  replayDamage,
  type VisitorMap,
  type VisitorSenses,
  visitorDark,
} from "@clockgrove/kernel";

import type { StoredEvent } from "../journal-reader.js";
import { computePayloadHash } from "../journal-verification.js";
import { VISITOR_MOBILITY } from "./events.js";

/** Inspectors lack the caller's public operands. Withhold the embedded result too. */
export function damageReceipt<
  E extends Pick<StoredEvent, "type" | "payload" | "policyVersions" | "payloadHash">,
>(event: E) {
  const record = event.payload as {
    restoration?: unknown;
    damage?: unknown;
    notice?: unknown;
    barTarget?: string;
    kind?: string;
    learnedBy?: unknown;
  };
  if (!record.restoration && !record.damage && !record.notice && !record.barTarget) {
    if (!record.learnedBy) return event;
    const { learnedBy: _, ...payload } = record;
    return { ...event, payload, payloadHash: computePayloadHash(payload) };
  }
  const payload = event.type === VISITOR_MOBILITY ? { kind: record.kind } : {};
  return { ...event, policyVersions: {}, payload, payloadHash: computePayloadHash(payload) };
}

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
  senses: VisitorSenses,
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
        ...bodyLimits(map, before),
        originLit: !visitorDark(map, origin, before, senses),
        lit: !visitorDark(map, change.spaceId, after, senses),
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
