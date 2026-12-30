import type { ObjectId } from "@clockgrove/contracts";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import {
  entitiesInside,
  findEntity,
  type VisitorIdentity,
  type WorldEntity,
  type WorldState,
  withEntities,
} from "@clockgrove/domain";
import {
  bodyLimits,
  type DamageChange,
  type DamageEffects,
  type DamageLight,
  perceiveVisitorSpeech,
  replayDamage,
  resolveAnchoredPerception,
  type VisitorMap,
  type VisitorSenses,
  visitorAudience,
  visitorDark,
  visitorItemById,
  visitorRoomSight,
} from "@clockgrove/kernel";
import type { StoredEvent } from "../journal-reader.js";
import { computePayloadHash } from "../journal-verification.js";
import type { VisitorAct } from "./act.js";
import { VISITOR_MOBILITY } from "./events.js";
import type { PerceiveRecorded, RecordedVisitorEvent } from "./family.js";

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
    handling?: unknown;
    work?: unknown;
    learnedBy?: unknown;
    seenInside?: unknown;
    recallWitnesses?: unknown;
    offered?: unknown;
    keptPromise?: true;
  };
  if (!record.restoration && !record.damage && !record.notice && !record.barTarget) {
    if (
      !record.work &&
      !record.handling &&
      !record.learnedBy &&
      !record.recallWitnesses &&
      !record.seenInside &&
      !record.offered &&
      !record.keptPromise
    )
      return event;
    const {
      work: _work,
      handling: _handling,
      learnedBy: _,
      seenInside: _inside,
      recallWitnesses: _recall,
      offered: _offered,
      keptPromise: _kept,
      ...payload
    } = record;
    return { ...event, payload, payloadHash: computePayloadHash(payload) };
  }
  const payload = event.type === VISITOR_MOBILITY ? { kind: record.kind } : {};
  return { ...event, policyVersions: {}, payload, payloadHash: computePayloadHash(payload) };
}

export interface DamageNotice extends DamageLight {
  readonly change: DamageChange;
  readonly impact?: "marked" | "cracked";
  readonly spilled?: readonly ObjectId[];
  readonly discoveries?: {
    readonly items: readonly ObjectId[];
    readonly witnesses: readonly VisitorIdentity[];
  };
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
  act: VisitorAct,
): DamageNotice[] {
  return changes.flatMap((change, index) => {
    if (change.to !== "fallen" && change.to !== "broken") return [];
    const {
      objectId,
      archetypeId,
      pose,
      spaceId: origin,
      containment,
    } = findEntity(before.entities, change.objectId)!;
    // A blow from the falling part belongs to the landing room, even across a boundary.
    const next = changes[index + 1];
    const impact =
      change.to === "fallen" &&
      change.on &&
      next?.objectId === change.on &&
      next.by === objectId &&
      (next.to === "marked" || next.to === "cracked")
        ? next.to
        : undefined;
    const originSight = visitorRoomSight(map, origin, before, senses);
    // Only direct contents now lying loose came into view. A nested box keeps its secrets.
    // The load that broke the container entered it during this same command.
    const contents = new Set(entitiesInside(before.entities, objectId));
    if (change.how === "load" && change.by) contents.add(change.by);
    const spilled =
      change.to === "broken" && !findEntity(after.entities, objectId)
        ? [...contents].flatMap((id) => {
            const loose = findEntity(after.entities, id);
            return loose && !loose.containment?.containerId && loose.spaceId === change.spaceId
              ? [loose.objectId]
              : [];
          })
        : [];
    const items = spilled.filter((id) => visitorItemById(map, id)?.discoverBy);
    const witnesses: VisitorIdentity[] = [];
    if (items.length && originSight.visible) {
      for (const {
        principalId,
        worldMembershipId,
        personaId,
        spaceId,
        steppedOut,
      } of before.visitors ?? []) {
        if (steppedOut || spaceId !== origin) continue;
        if (
          act.perception &&
          resolveAnchoredPerception(
            before,
            {
              eventId: act.eventId,
              commandId: act.commandId,
              targetId: objectId,
              spaceId,
              modality: "sight",
            },
            act.perception.policy,
            { observerId: `scene:${personaId}`, spaceId, ceiling: "full" },
            "recorded-light",
          )?.detailLevel !== "full"
        )
          continue;
        witnesses.push({ principalId, worldMembershipId, personaId });
      }
    }
    return [
      {
        change,
        ...(impact && { impact }),
        ...(spilled.length && { spilled }),
        ...(witnesses.length && { discoveries: { items, witnesses } }),
        prior: encodeCanonicalNode({
          objectId,
          archetypeId,
          pose,
          spaceId: origin,
          ...(containment && { containment }),
        }),
        origin,
        ...bodyLimits(map, before),
        originLit: !originSight.dark,
        lit: !visitorDark(map, change.spaceId, after, senses),
      },
    ];
  });
}

interface WitnessedInjury {
  observerId: string;
  spaceId: string;
  injury: "blow" | "fall" | "collapse";
}

/** A victim must be able to identify the visitor at contact, even when a fall reaches another room. */
export function recordedDamage(effects: DamageEffects, act: VisitorAct) {
  const victims = new Map<string, WitnessedInjury>();
  if (act.perception)
    for (const { target, actor, kind, spaceId } of effects.harm?.changes ?? []) {
      if (
        !("objectId" in target) ||
        !actor ||
        "objectId" in actor ||
        actor.personaId !== act.personaId ||
        spaceId !== act.spaceId ||
        (kind !== "blow" && kind !== "fall" && kind !== "collapse")
      )
        continue;
      const observerId = target.objectId;
      if (
        !victims.has(observerId) &&
        visitorAudience(act.state, spaceId, act, act.perception.policy, observerId).seen.includes(
          observerId,
        )
      )
        victims.set(observerId, { observerId, spaceId, injury: kind });
    }
  return encodeCanonicalNode(
    victims.size ? { ...effects, witnessed: [...victims.values()] } : effects,
  );
}

export function witnessedInjuries(
  event: RecordedVisitorEvent,
  record: readonly unknown[],
  other?: PerceiveRecorded,
): PerceiveRecorded | undefined {
  const actorId = event.attribution?.personaId;
  const { witnessed } = decodeCanonicalNode(record) as { witnessed?: WitnessedInjury[] };
  if (!actorId || !witnessed?.length) return other;
  return (state, policy, options) => {
    const injuries = witnessed.flatMap(({ observerId, spaceId, injury }) =>
      perceiveVisitorSpeech(
        state,
        {
          type: event.type,
          eventId: event.eventId,
          commandId: event.commandId,
          actorId,
          spaceId,
          injury,
          targetId: observerId,
          observers: [{ observerId, modality: "sight", reasonCode: "direct-target" }],
        },
        policy,
        options,
      ),
    );
    // A source has one perception and episode per observer.
    const owners = new Set(injuries.map(({ draft }) => draft.actorId));
    return [
      ...injuries,
      ...(other?.(state, policy, options) ?? []).filter(({ draft }) => !owners.has(draft.actorId)),
    ];
  };
}
export function applyDamage(before: WorldState, state: WorldState, record: readonly unknown[]) {
  return replayDamage(before, state, decodeCanonicalNode(record) as DamageEffects);
}

/** A broken target has already gone when the journal reaches its sound. */
export function beforeDamage(state: WorldState, notice: Pick<DamageNotice, "prior">) {
  const prior = decodeCanonicalNode(notice.prior) as WorldEntity;
  return { ...state, entities: withEntities(state.entities, [[prior.objectId, prior]]) };
}
