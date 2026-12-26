import {
  type GameDeclaration,
  type GameFact,
  type GamePerson,
  gamePhase,
  nextPlayer,
  type OpenGame,
  personOf,
  samePerson,
} from "@clockgrove/domain";

export interface GameMove extends GamePerson {
  readonly gameId: string;
  readonly kind: string;
  readonly duration: number;
  readonly together: boolean;
}

export function turnView(
  game: GameDeclaration,
  open: OpenGame,
  viewer: GamePerson,
  nameOf: (id: string) => string,
) {
  const phase = gamePhase(game, open);
  if (!phase || open.since === undefined) return null;
  const next = phase.rule === "ordered" && nextPlayer(open);
  const own = open.turn?.seats.find((one) => samePerson(one, viewer));
  return {
    ...phase,
    ...(next && {
      player: { id: next.personaId, name: nameOf(next.personaId), you: samePerson(next, viewer) },
    }),
    acts: own?.acts ?? 0,
    done: own?.done ?? false,
    ...(phase.rule === "together" && { remainingMs: phase.lengthMs - (own?.spentMs ?? 0) }),
    ...(open.turn?.deadline && { deadline: open.turn.deadline }),
  };
}

/** One settlement can close at most one phase. Never run through empty rounds. */
export function settleTurn(
  game: GameDeclaration,
  open: OpenGame,
  moves: readonly GameMove[],
  present: (who: GamePerson) => boolean,
  wallTime: (() => bigint) | undefined,
  record: (fact: GameFact) => void,
): number {
  const phase = gamePhase(game, open);
  if (!game.turns || !phase || open.since === undefined) return 0;
  const active = open.players.filter((one) => one.status === "playing");
  if (!active.length) return 0;
  const seats = [...(open.turn?.seats ?? [])];
  let changed = false;
  let by: GamePerson = active[0]!;
  for (const move of moves) {
    if (move.gameId !== open.gameId || !active.some((one) => samePerson(one, move))) continue;
    const previous = seats.findIndex((one) => samePerson(one, move));
    const prior = seats[previous];
    const acts = (prior?.acts ?? 0) + 1;
    const spentMs = phase.rule === "together" ? (prior?.spentMs ?? 0) + move.duration : 0;
    const done =
      move.kind === "game-pass" ||
      (phase.rule === "together" && spentMs === phase.lengthMs) ||
      !!(
        phase.end && ("count" in phase.end ? acts >= phase.end.count : phase.end.act === move.kind)
      );
    seats[previous < 0 ? seats.length : previous] = { ...personOf(move), acts, spentMs, done };
    by = move;
    changed = true;
  }
  const waiting =
    phase.rule === "together" && phase.waitFor === "present" ? active.filter(present) : active;
  const expired =
    phase.rule === "together" &&
    open.turn?.deadline !== undefined &&
    wallTime !== undefined &&
    wallTime() >= BigInt(open.turn.deadline);
  const complete =
    expired ||
    (phase.rule === "free"
      ? seats.some((one) => one.done)
      : (waiting.length > 0 || seats.some((one) => one.done)) &&
        waiting.every((who) => seats.some((one) => one.done && samePerson(who, one))));
  const { phases } = game.turns;
  const next = complete ? phases[(phases.indexOf(phase) + 1) % phases.length]! : phase;
  let deadline = complete ? undefined : open.turn?.deadline;
  if (!deadline && next.rule === "together" && next.deadlineMs && wallTime)
    deadline = String(wallTime() + BigInt(next.deadlineMs));
  if (changed || complete || deadline !== open.turn?.deadline)
    record({
      action: "game-turn",
      gameId: open.gameId,
      ...personOf(by),
      turn: { phase: next.id, seats: complete ? [] : seats, ...(deadline && { deadline }) },
    });
  return complete && phase.rule === "together" && phase.advance ? phase.lengthMs : 0;
}
