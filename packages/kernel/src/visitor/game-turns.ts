import {
  ABANDONED,
  AGREED,
  applyGameFact,
  GAVE_UP,
  type GameDeclaration,
  type GameFact,
  type GameOutcome,
  type GamePerson,
  type GamePlayer,
  type GamesState,
  gamePhase,
  nextPlayer,
  type OpenGame,
  personOf,
  samePerson,
  turnRefusal,
} from "@clockgrove/domain";
import { openRound, roundDue, sealedView, settleRound } from "./sealed-rounds.js";

type Character = NonNullable<NonNullable<GameDeclaration["turns"]>["characters"]>[number];
export type CharacterChoice = (
  seat: Character,
  gameId: string,
  phase: string,
) => string | undefined;

// A game identity only. It has no visitor body, credential or world grant.
// package-export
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
  /**
   * No act: whoever it names left the game's space between the moves around it, and so the game. In
   * its own closed `round`, all who leave have left before the game goes on or ends.
   */
  readonly leaves?: "round" | "between";
}

export const unfinished = (game: GameDeclaration): GameOutcome => ({
  name: "Abandoned",
  says: `${game.name} was left unfinished.`,
  result: "neither",
  others: "neither",
});

interface Quitting {
  readonly ending: string;
  readonly outcome: GameOutcome;
  readonly named: (player: GamePlayer) => boolean;
}

/** How a game ends whose players have left it or agreed to stop, or `undefined` while it goes on. */
export function quitting(game: GameDeclaration, open: OpenGame): Quitting | undefined {
  const { players, sides, since, invited } = open;
  const left = { ending: ABANDONED, outcome: unfinished(game), named: () => false };
  // One that started with the world waits for whoever comes.
  if (!players.length) return sides && !invited.length ? left : undefined;
  const playing = players.filter(({ status }) => status === "playing");
  if (!sides && playing.length < (since === undefined ? 1 : game.players.min))
    return {
      ending: GAVE_UP,
      outcome: game.givingUp,
      named: ({ status }) => status === "gave-up",
    };
  const characters = game.turns?.characters ?? [];
  const character = (who: GamePerson) =>
    characters.some(({ actorId }) => samePerson(who, characterSeat(actorId)));
  // A clock tick must never play an unattended table against itself.
  if (characters.length && playing.every(character)) return left;
  if (playing.every(({ agrees }) => agrees))
    return { ending: AGREED, outcome: game.agreeing, named: () => true };
  return undefined;
}

export function turnView(
  game: GameDeclaration,
  open: OpenGame,
  viewer: GamePerson,
  nameOf: (id: string) => string,
) {
  const phase = gamePhase(game, open);
  if (!phase || open.since === undefined) return null;
  if (phase.rule === "sealed") return sealedView(open, phase, viewer);
  const next = phase.rule === "ordered" && nextPlayer(open, phase.first);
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
  canAgree: (player: GamePlayer) => boolean,
  choose?: CharacterChoice,
): number {
  const initial = gamePhase(game, open);
  if (!game.turns || !initial || open.since === undefined) return 0;
  let phase = initial;
  const active = open.players.filter((one) => one.status === "playing");
  if (!active.length) return 0;
  // A settled round goes on to the next phase below, as any other does.
  const settled = initial.rule === "sealed";
  if (initial.rule === "sealed" && (open.turn?.waits || !open.turn?.closed)) {
    settleRound(game, open, initial, active[0]!, wallTime, record);
    return 0;
  }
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
        "end" in phase &&
        phase.end &&
        ("count" in phase.end ? acts >= phase.end.count : phase.end.act === move.kind)
      );
    seats[previous < 0 ? seats.length : previous] = { ...personOf(move), acts, spentMs, done };
    by = move;
    changed = true;
  };
  if (!settled) for (const move of moves) apply(move);
  const previous = open.turn?.holder;
  const expired =
    open.turn?.deadline !== undefined &&
    wallTime !== undefined &&
    wallTime() >= BigInt(open.turn.deadline);
  const timedOut =
    expired &&
    phase.rule === "ordered" &&
    previous &&
    active.some((player) => samePerson(player, previous));
  const advance = timedOut && phase.rule === "ordered" && phase.onTimeout === "advance";
  if (timedOut && !advance) {
    apply({ ...previous, gameId: open.gameId, kind: "game-pass", duration: 0, together: false });
  }

  const characters = game.turns.characters ?? [];
  let reset = false;
  const progress = () => ({
    ...open,
    turn: { phase: phase.id, seats, ...(!reset && previous && { holder: previous }) },
  });
  const reply = (character: Character, player: GamePlayer) => {
    const who = characterSeat(character.actorId);
    const { gameId } = open;
    const picked = character.model && choose?.(character, gameId, phase.id);
    const action = character.model?.options.find((kind) => kind === picked) ?? character.fallback;
    const play = (kind: typeof action) => {
      record({ action: kind, ...who, gameId });
      apply({ ...who, gameId, kind, duration: 0, together: phase.rule === "together" });
    };
    play(action === "game-agree" && !canAgree(player) ? "game-pass" : action);
    if (!seats.some((one) => samePerson(one, who) && one.done)) play("game-pass");
  };
  // Rotation may wrap through the character list. Each reply finishes one seat.
  const orderedReplies = () => {
    if (phase.rule !== "ordered") return;
    for (const _seat of characters) {
      const next = nextPlayer(progress(), phase.first);
      if (!next) break;
      const character = characters.find((one) => samePerson(characterSeat(one.actorId), next));
      if (!character) break;
      reply(character, next);
    }
  };
  if (phase.rule === "ordered") {
    if (!advance) orderedReplies();
  } else if (changed && !expired) {
    for (const character of characters) {
      if (phase.rule === "free" && seats.some((one) => one.done)) break;
      const who = characterSeat(character.actorId);
      const player = active.find((one) => samePerson(one, who));
      if (player && !turnRefusal(game, progress(), who, 0)) reply(character, player);
    }
  }
  const waiting =
    phase.rule === "together" && phase.waitFor === "present" ? active.filter(present) : active;
  const complete =
    settled ||
    (expired && phase.rule === "together") ||
    advance ||
    (phase.rule === "free"
      ? seats.some((one) => one.done)
      : (waiting.length > 0 || seats.some((one) => one.done)) &&
        waiting.every((who) => seats.some((one) => one.done && samePerson(who, one))));
  const earned =
    complete && (initial.rule === "together" || initial.rule === "sealed") && initial.advance
      ? initial.lengthMs
      : 0;
  if (complete) {
    const { phases } = game.turns;
    phase = phases[(phases.indexOf(initial) + 1) % phases.length]!;
    if (phase.rule === "sealed") {
      const opened = openRound(game, open, phase, wallTime);
      record({ action: "game-turn", gameId: open.gameId, ...personOf(by), ...opened });
      return earned;
    }
    reset = true;
    seats.length = 0;
    orderedReplies();
  }
  const round = open.turn?.round;
  const holder = phase.rule === "ordered" ? nextPlayer(progress(), phase.first) : undefined;
  const beginsTurn =
    phase.rule === "together"
      ? complete || !open.turn
      : holder && (complete || !previous || !samePerson(previous, holder));
  let deadline = complete || beginsTurn ? undefined : open.turn?.deadline;
  if (!deadline && phase.rule !== "free" && phase.deadlineMs && wallTime)
    deadline = String(wallTime() + BigInt(phase.deadlineMs));
  if (changed || complete || beginsTurn || deadline !== open.turn?.deadline)
    record({
      action: "game-turn",
      gameId: open.gameId,
      ...personOf(by),
      ...(beginsTurn && { beginsTurn: true as const }),
      turn: {
        phase: phase.id,
        seats,
        ...(holder && { holder: personOf(holder) }),
        ...(deadline && { deadline }),
        ...(round && { round }),
      },
    });
  return earned;
}

/**
 * Settles `moves` one after another, each on what the one before it left, so a turn that one ends is
 * the next player's for the move after it. One `game-turn` tells where they leave the game: nobody is
 * told of a turn that was over before anyone could take it. Whoever leaves between two moves keeps
 * what they had done, and is out of the game for the rest; a game that ends so settles no further.
 */
export function settleMoves(
  game: GameDeclaration,
  open: OpenGame,
  moves: readonly GameMove[],
  time: bigint,
  present: (who: GamePerson) => boolean,
  wallTime: (() => bigint) | undefined,
  record: (fact: GameFact) => void,
  canAgree: (player: GamePlayer) => boolean,
  choose?: CharacterChoice,
): number {
  const facts: GameFact[] = [];
  let now = open;
  let earned = 0;
  const keep = (fact: GameFact) => {
    const only = { started: [], open: [now], ended: [], tables: [] };
    now = applyGameFact(only, fact, time).open[0]!;
    facts.push(fact);
  };
  const settle = (made: readonly GameMove[]) => {
    earned += settleTurn(game, now, made, present, wallTime, keep, canAgree, choose);
  };
  // A sealed round asks whoever follows its leavers, or goes on to the next phase, once for them all.
  let asks = gamePhase(game, open)?.rule === "sealed";
  let over = false;
  for (const move of moves) {
    if (move.leaves) {
      if (!now.players.some((one) => one.status === "playing" && samePerson(one, move))) continue;
      keep({ action: "game-give-up", gameId: now.gameId, ...personOf(move) });
      over = quitting(game, now) !== undefined;
      if (over) break;
      asks = gamePhase(game, now)?.rule === "sealed";
      if (asks) continue;
    }
    settle(move.leaves ? [] : [move]);
  }
  if (asks && !over) settle([]);
  const last = facts.findLast(({ action }) => action === "game-turn");
  // Everyone hears of a round that opened, though a leaver's successor was asked right after.
  const opened = facts.some((fact) => fact.action === "game-turn" && fact.news === "opened");
  const began = facts.some((fact) => fact.action === "game-turn" && fact.beginsTurn);
  for (const fact of facts)
    if (fact.action !== "game-turn") record(fact);
    else if (fact === last) {
      const { to, ...told } = fact;
      record({
        ...told,
        ...(opened ? { news: "opened" as const } : to && { to }),
        ...(began &&
          (fact.turn.holder || gamePhase(game, now)?.rule === "together") && {
            beginsTurn: true as const,
          }),
      });
    }
  return earned;
}

/** Records as gone everyone whom orders took out of the game's space before its closed round was settled. */
export function leaveRound(
  { gameId, players }: OpenGame,
  moves: readonly GameMove[],
  record: (fact: GameFact) => void,
): void {
  for (const player of players)
    if (
      player.status === "playing" &&
      moves.some((move) => move.leaves === "round" && samePerson(move, player))
    )
      record({ action: "game-give-up", gameId, ...personOf(player) });
}

/** The games still open as `moves` leave them and their turns, for judging the move after them. */
// package-export
export function afterMoves(
  declared: readonly GameDeclaration[],
  open: readonly OpenGame[],
  moves: readonly GameMove[],
  time: bigint,
  present: (who: GamePerson) => boolean,
  wallTime: (() => bigint) | undefined,
): readonly OpenGame[] {
  return open.flatMap((one) => {
    const mine = moves.filter(({ gameId }) => gameId === one.gameId);
    const game = mine.length && declared.find(({ id }) => id === one.game);
    if (!game) return [one];
    // What a closed round holds is settled before its game can end, and so is one whose time is up.
    const closed = one.turn?.closed || (wallTime && roundDue(game, one, wallTime()));
    const isCharacter = (who: GamePerson) =>
      game.turns?.characters?.some(({ actorId }) => samePerson(who, characterSeat(actorId)));
    let games = { started: [], open: [one], ended: [], tables: [] } as GamesState;
    const keep = (fact: GameFact) => {
      games = applyGameFact(games, fact, time);
    };
    leaveRound(one, mine, keep);
    if (quitting(game, games.open[0]!)) return closed ? games.open : [];
    // Whatever a character chooses, its turn is over: only how is left to the settlement.
    settleMoves(
      game,
      games.open[0]!,
      mine,
      time,
      (who) => isCharacter(who) || present(who),
      wallTime,
      keep,
      () => false,
    );
    const [left] = games.open;
    return !closed && quitting(game, left!) ? [] : [left!];
  });
}
