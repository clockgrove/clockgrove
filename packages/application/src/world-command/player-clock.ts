import {
  elapsedVitals,
  reduceWorldEvent,
  visitorKey,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import { settlePlayerNeeds, type VisitorMap, type WorldSemanticEvent } from "@clockgrove/kernel";
import type { JournalExecuteRequest } from "../journal.js";
import { controlEventId } from "./record.js";

function carriesDamage(event: WorldSemanticEvent) {
  return (
    event.type === "structure.damaged" ||
    event.type === "resident.stepped" ||
    event.type === "resident.dropped" ||
    event.type === "resident.took"
  );
}

/** Kernel IDs are local to simulation. Bind every contact before sealing or
 * applying it, even when no player clock needs to advance. */
export function bindPhysicalContacts(
  batch: readonly WorldSemanticEvent[],
  request: JournalExecuteRequest,
  offset: number,
) {
  let recorded: WorldSemanticEvent[] | undefined;
  for (const [index, event] of batch.entries()) {
    if (event.waterHarm) {
      const cause = controlEventId(request, offset + index);
      const changes = event.waterHarm.changes.map((change) => ({ ...change, cause }));
      recorded ??= [...batch];
      recorded[index] = { ...event, waterHarm: { ...event.waterHarm, changes } };
      continue;
    }
    if (!carriesDamage(event)) continue;
    const damage = event.payload.damage;
    if (!damage?.harm) continue;
    const cause = controlEventId(request, offset + index);
    const changes = damage.harm.changes.map((change) => ({ ...change, cause }));
    const harm = { ...damage.harm, changes };
    recorded ??= [...batch];
    recorded[index] = {
      ...event,
      payload: { ...event.payload, damage: { ...damage, harm } },
    } as WorldSemanticEvent;
  }
  return recorded;
}

/** A command can cross weather and fire changes. Settle each interval under the
 * preceding conditions and keep its result on the event that ended it. */
export function settlePlayerClock(
  before: WorldState,
  batch: readonly WorldSemanticEvent[],
  policy: WorldBehaviorPolicy,
  request: JournalExecuteRequest,
  rules: NonNullable<VisitorMap["playerNeeds"]>,
  offset: number,
) {
  if (!before.visitors?.some((body) => body.spaceId && body.needs && !body.needs.diedBy)) return;
  let state = before;
  const events = batch.map((event, index) => {
    const previous = state;

    // The kernel decided contact before the application integrated the interval.
    // Charge the same approved steps against health at impact, in journal order.
    const damage = carriesDamage(event) ? event.payload.damage : undefined;
    const contact = event.waterHarm ?? damage?.harm;
    if (contact) {
      const cause = controlEventId(request, offset + index);
      const at = settlePlayerNeeds(
        previous,
        { ...previous, simulationTime: event.simulationTime },
        policy,
        cause,
        rules.dangers,
      );
      const health = new Map(at.visitors?.map((b) => [visitorKey(b), b.needs?.health]));
      const changes = contact.changes.map((change) => {
        if ("objectId" in change.target) return change;
        const key = visitorKey(change.target);
        const from = health.get(key);
        const loss = change.kind !== "battle" ? rules.harmSteps?.[change.kind] : undefined;
        if (loss === undefined || from === undefined)
          throw new Error("Missing physical contact terms");
        const to = Math.max(0, from - loss);
        health.set(key, to);
        return { ...change, from, to };
      });
      const harm = { ...contact, changes };

      const recorded = {
        ...event,
        ...(event.waterHarm
          ? { waterHarm: harm }
          : { payload: { ...event.payload, damage: { ...damage, harm } } }),
        ...(previous.simulationTime !== event.simulationTime && {
          playerVitals: elapsedVitals(at.visitors!),
        }),
      } as WorldSemanticEvent;
      state = reduceWorldEvent(previous, recorded);
      return recorded;
    }
    state = reduceWorldEvent(previous, event);
    if (state.simulationTime === previous.simulationTime) return event;
    state = settlePlayerNeeds(
      previous,
      state,
      policy,
      controlEventId(request, offset + index),
      rules.dangers,
    );
    return { ...event, playerVitals: elapsedVitals(state.visitors!) };
  });
  return { visitors: state.visitors!, events };
}
