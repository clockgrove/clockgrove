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

function isRoundEvent(event: WorldSemanticEvent) {
  return (
    event.type === "resident.stepped" ||
    event.type === "resident.dropped" ||
    event.type === "resident.took"
  );
}

/** Kernel IDs are local to simulation. Bind every contact before sealing or
 * applying it, even when no player clock needs to advance. */
export function bindResidentContacts(
  batch: readonly WorldSemanticEvent[],
  request: JournalExecuteRequest,
  offset: number,
) {
  let recorded: WorldSemanticEvent[] | undefined;
  for (const [index, event] of batch.entries()) {
    if (!isRoundEvent(event)) continue;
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
    if (isRoundEvent(event) && event.payload.damage?.harm) {
      const damage = event.payload.damage;
      const contact = event.payload.damage.harm;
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
        const loss =
          change.kind === "blow" || change.kind === "fall" || change.kind === "collapse"
            ? rules.harmSteps?.[change.kind]
            : undefined;
        if (loss === undefined || from === undefined)
          throw new Error("Missing resident contact terms");
        const to = Math.max(0, from - loss);
        health.set(key, to);
        return { ...change, from, to };
      });
      const harm = { ...contact, changes };

      const recorded = {
        ...event,
        payload: { ...event.payload, damage: { ...damage, harm } },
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
