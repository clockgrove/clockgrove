import type { TimelineClockPolicy, VisitorIdentity } from "@clockgrove/application";
import { type GameTurn, samePerson, visitorKey, type WorldState } from "@clockgrove/domain";
import { sha256Hex } from "@clockgrove/kernel";

const key = (...parts: unknown[]) => sha256Hex(new TextEncoder().encode(JSON.stringify(parts)));

/** Only the outstanding request's fingerprint goes into the member's delivery record. */
export function skipRequests(
  clock: TimelineClockPolicy,
  state: WorldState,
  reader: VisitorIdentity,
): { player: VisitorIdentity; wait: string }[] {
  const votes = clock.skip;
  if (
    !votes ||
    clock.time !== "play" ||
    !clock.running ||
    votes.some((one) => samePerson(one, reader))
  )
    return [];
  const players = new Set(
    state.visitors
      ?.filter((body) => (body.spaceId !== null || body.steppedOut) && !body.needs?.diedBy)
      .map(visitorKey),
  );
  if (!players.has(visitorKey(reader))) return [];
  return votes.flatMap((one) =>
    one.until !== undefined && players.has(visitorKey(one))
      ? [{ player: one, wait: key("skip", visitorKey(one), one.until.toString()) }]
      : [],
  );
}

/**
 * Progress within a turn does not change its identity. A round's reminder does: it is told again to
 * whoever still owes orders, in place of the opening.
 */
export function turnKey(gameId: string, turn: GameTurn, present = false) {
  return key(
    "turn",
    gameId,
    turn.phase,
    turn.round,
    turn.deadline,
    present,
    ...(turn.remindAt ? ["reminder due"] : []),
  );
}

/** Whether this seat still owes a move, including its phase's presence rule. */
export function owesMove(
  state: WorldState,
  gameId: string,
  turn: GameTurn,
  reader: VisitorIdentity,
  present: boolean,
) {
  const game = state.games?.open.find((one) => one.gameId === gameId);
  if (
    !game?.players.some((one) => one.status === "playing" && samePerson(one, reader)) ||
    game.since === undefined ||
    turn.closed
  )
    return false;
  if (
    present &&
    !state.visitors?.some(
      (body) => samePerson(body, reader) && body.spaceId !== null && !body.steppedOut,
    )
  )
    return false;
  if (turn.holder) return samePerson(turn.holder, reader);
  const seat = turn.seats.find((one) => samePerson(one, reader));
  return !seat?.done && (!turn.waits || !!seat);
}
