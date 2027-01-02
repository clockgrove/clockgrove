import { findEntity, type WorldBehaviorPolicy, type WorldState } from "@clockgrove/domain";
import { shopAmount } from "./prices.js";

// A place holds only its own piles. A term bought here survives withdrawal and selling out.
// package-export
export function stallTerms(
  state: WorldState,
  shops: NonNullable<WorldBehaviorPolicy["shops"]>,
  personaId: string,
) {
  const fee = shops.stallFees?.find((row) => findEntity(state.entities, row.tillId));
  if (!fee) return;
  const { tillId, durationMs, warnMs } = fee;
  const body = state.visitors?.find((row) => row.personaId === personaId);
  const term = body?.stallTerm;
  const until = term?.until;
  const paid =
    durationMs === undefined
      ? !!body?.stallPaidOnce
      : until !== undefined && state.simulationTime < until;
  return {
    tillId,
    amount: shopAmount(state, fee),
    durationMs,
    warnMs,
    paid,
    until,
    closed: !!term?.posted && !paid,
    warning:
      !!term?.posted &&
      paid &&
      until !== undefined &&
      warnMs !== undefined &&
      state.simulationTime + BigInt(warnMs) >= until,
  };
}
