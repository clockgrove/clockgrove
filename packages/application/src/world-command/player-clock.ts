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
    const contact =
      event.waterHarm ?? (carriesDamage(event) ? event.payload.damage?.harm : undefined);
    if (!contact) continue;
    const cause = controlEventId(request, offset + index);
    const changes = contact.changes.map((change) => ({ ...change, cause }));
    recorded ??= [...batch];
    recorded[index] = withContact(event, { ...contact, changes });
  }
  return recorded;
}

function withContact(
  event: WorldSemanticEvent,
  harm: NonNullable<WorldSemanticEvent["waterHarm"]>,
): WorldSemanticEvent {
  if (event.waterHarm) return { ...event, waterHarm: harm };
  if (!carriesDamage(event) || !event.payload.damage?.harm)
    throw new Error("Missing physical contact");
  const damage = { ...event.payload.damage, harm };
  return { ...event, payload: { ...event.payload, damage } } as WorldSemanticEvent;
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
  bodies?: VisitorMap["bodies"],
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
        bodies,
      );
      const health = new Map(at.visitors?.map((b) => [visitorKey(b), b.needs?.health]));
      const changes = contact.changes.map((change) => {
        if ("objectId" in change.target) return change;
        const key = visitorKey(change.target);
        // The incoming party spent the interval in transit. Its approved contact
        // already carries cargo health under the destination identities.
        const from = event.type === "place.arrived" ? change.from : health.get(key);
        const loss = change.kind !== "battle" ? rules.harmSteps?.[change.kind] : undefined;
        if (loss === undefined || from === undefined)
          throw new Error("Missing physical contact terms");
        const to = Math.max(0, from - loss);
        health.set(key, to);
        return { ...change, from, to };
      });
      const impact = withContact(event, { ...contact, changes });
      const recorded: WorldSemanticEvent =
        previous.simulationTime === event.simulationTime
          ? impact
          : { ...impact, playerVitals: elapsedVitals(at.visitors!) };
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
      bodies,
    );
    return { ...event, playerVitals: elapsedVitals(state.visitors!) };
  });
  return { visitors: state.visitors!, events };
}
