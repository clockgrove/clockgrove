import {
  type GameDeclaration,
  type GameFact,
  type GamePerson,
  gamePhase,
  nextPlayer,
  type OpenGame,
  personOf,
  samePerson,
  turnRefusal,
} from "@clockgrove/domain";
import { nextTurn, sealedView, settleRound } from "./sealed-rounds.js";

type Character = NonNullable<NonNullable<GameDeclaration["turns"]>["characters"]>[number];
export type CharacterChoice = (
  seat: Character,
  gameId: string,
  phase: string,
) => string | undefined;

// A game identity only. It has no visitor body, credential or world grant.
export function characterSeat(actorId: string): GamePerson {
  return {
    principalId: "game-character",
    worldMembershipId: "game-character:" + actorId,
    personaId: actorId,
  };
}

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
  if (phase.rule === "sealed") return sealedView(game, open, phase, viewer);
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
  choose?: CharacterChoice,
): number {
  const phase = gamePhase(game, open);
  if (!game.turns || !phase || open.since === undefined) return 0;
  const active = open.players.filter((one) => one.status === "playing");
  if (!active.length) return 0;
  if (phase.rule === "sealed") return settleRound(game, open, phase, active[0]!, wallTime, record);
  const seats = [...(open.turn?.seats ?? [])];
  let changed = false;
  let by: GamePerson = active[0]!;
  const apply = (move: GameMove) => {
    if (move.gameId !== open.gameId || !active.some((one) => samePerson(one, move))) return;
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
  };
  for (const move of moves) apply(move);
  const expired =
    phase.rule === "together" &&
    open.turn?.deadline !== undefined &&
    wallTime !== undefined &&
    wallTime() >= BigInt(open.turn.deadline);
  // Check each reply against progress including the triggering act and any earlier replies.
  for (const character of game.turns.characters ?? []) {
    if (expired || (!changed && phase.rule !== "ordered")) break;
    if (phase.rule === "free" && seats.some((one) => one.done)) break;
    const who = characterSeat(character.actorId);
    if (!active.some((player) => samePerson(player, who))) continue;
    const now = { ...open, turn: { phase: phase.id, seats } };
    if (turnRefusal(game, now, who, 0)) continue;
    const { gameId } = open;
    const picked = character.model && choose?.(character, gameId, phase.id);
    const action = character.model?.options.find((kind) => kind === picked) ?? character.fallback;
    const play = (kind: typeof action) => {
      record({ action: kind, ...who, gameId });
      apply({ ...who, gameId, kind, duration: 0, together: phase.rule === "together" });
    };
    play(action);
    if (!seats.some((one) => samePerson(one, who) && one.done)) play("game-pass");
  }
  const waiting =
    phase.rule === "together" && phase.waitFor === "present" ? active.filter(present) : active;
  const complete =
    expired ||
    (phase.rule === "free"
      ? seats.some((one) => one.done)
      : (waiting.length > 0 || seats.some((one) => one.done)) &&
        waiting.every((who) => seats.some((one) => one.done && samePerson(who, one))));
  const round = open.turn?.round;
  let deadline = open.turn?.deadline;
  if (!deadline && phase.rule === "together" && phase.deadlineMs && wallTime)
    deadline = String(wallTime() + BigInt(phase.deadlineMs));
  if (changed || complete || deadline !== open.turn?.deadline)
    record({
      action: "game-turn",
      gameId: open.gameId,
      ...personOf(by),
      ...(complete
        ? nextTurn(game.turns, phase, open.turn, wallTime)
        : {
            turn: {
              phase: phase.id,
              seats,
              ...(deadline && { deadline }),
              ...(round && { round }),
            },
          }),
    });
  return complete && phase.rule === "together" && phase.advance ? phase.lengthMs : 0;
}
