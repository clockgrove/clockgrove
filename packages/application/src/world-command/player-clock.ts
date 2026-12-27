import {
  elapsedVitals,
  reduceWorldEvent,
  type WorldBehaviorPolicy,
  type WorldState,
} from "@clockgrove/domain";
import { settlePlayerNeeds, type WorldSemanticEvent } from "@clockgrove/kernel";
import type { JournalExecuteRequest } from "../journal.js";
import { controlEventId } from "./record.js";

/** A command can cross weather and fire changes. Settle each interval under the
 * preceding conditions and keep its result on the event that ended it. */
export function settlePlayerClock(
  before: WorldState,
  batch: readonly WorldSemanticEvent[],
  policy: WorldBehaviorPolicy,
  request: JournalExecuteRequest,
  dangers: Parameters<typeof settlePlayerNeeds>[4],
) {
  if (!before.visitors?.some((body) => body.spaceId && body.needs && !body.needs.diedBy)) return;
  let state = before;
  const events = batch.map((event, index) => {
    const previous = state;
    state = reduceWorldEvent(previous, event);
    if (state.simulationTime === previous.simulationTime) return event;
    state = settlePlayerNeeds(previous, state, policy, controlEventId(request, index), dangers);
    return { ...event, playerVitals: elapsedVitals(state.visitors!) };
  });
  return { visitors: state.visitors!, events };
}
