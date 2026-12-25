import {
  ABANDONED,
  AGREED,
  applyGameFact,
  entityIsActive,
  GAVE_UP,
  type GameCondition,
  type GameDeclaration,
  type GameFact,
  type GameOutcome,
  type GamePlayer,
  type GamesState,
  type GameTable,
  gameTable,
  MAX_GAME_INVITED,
  type OpenGame,
  type WorldEntity,
} from "@clockgrove/domain";
import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    games: true;
  }
}

/** What a player does about a game, beside playing it. */
export type GameAction =
  | { readonly kind: "game-start"; readonly game: string }
  | { readonly kind: "game-invite"; readonly gameId: string; readonly personaId: string }
  | { readonly kind: "game-join" | "game-give-up" | "game-agree"; readonly gameId: string };

/** The world as a game's conditions read it. */
export interface GameWorld {
  readonly time: bigint;
  readonly thing: (id: string) => WorldEntity | undefined;
  /** The visitors in the world, each where they stand. */
  readonly visitors: readonly { readonly personaId: string; readonly spaceId: string }[];
  readonly holds: (personaId: string, thing: string) => boolean;
}

/** What just happened, as the declared starts read it. */
export interface GameHappenings {
  /** Whoever came into the world with the act. */
  readonly arrived?: { readonly personaId: string; readonly roles: readonly string[] };
  /** Whoever did it, `null` for the world itself, or `undefined` when it did not happen. */
  readonly happened: (type: string, thing: string | undefined) => string | null | undefined;
  /** Whether an ending may stop this world. */
  readonly mayStop: boolean;
}

type Playing = { readonly game: OpenGame; readonly player: GamePlayer };

/** How deep a thing may lie in others and still count as inside; a decision of issue 2173. */
const MAX_NESTING = 16;

function inside(world: GameWorld, thing: string, container: string): boolean {
  let at = world.thing(thing)?.containment?.containerId;
  for (let depth = 0; at !== undefined && depth < MAX_NESTING; depth += 1) {
    if (at === container) return true;
    at = world.thing(at)?.containment?.containerId;
  }
  return false;
}

function holdsFor(condition: GameCondition, world: GameWorld, playing: Playing): boolean {
  const { player, game } = playing;
  const present = (id: string) => {
    const thing = world.thing(id);
    return thing !== undefined && entityIsActive(thing) ? thing : undefined;
  };
  switch (condition.is) {
    case "thing-in":
      return present(condition.thing)?.spaceId === condition.space;
    case "thing-inside":
      return (
        present(condition.thing) !== undefined &&
        inside(world, condition.thing, condition.container)
      );
    case "thing-state":
      return condition.state === "gone"
        ? present(condition.thing) === undefined
        : world.thing(condition.thing)?.useCondition?.[condition.state] === true;
    case "amount": {
      const held = present(condition.thing)?.resource?.quantity ?? 0;
      return held >= (condition.atLeast ?? 0) && held <= (condition.atMost ?? held);
    }
    case "player-in":
      return world.visitors.some(
        ({ personaId, spaceId }) => personaId === player.personaId && spaceId === condition.space,
      );
    case "player-holds":
      return (
        present(condition.thing) !== undefined && world.holds(player.personaId, condition.thing)
      );
    case "score":
      return player.score >= condition.atLeast;
    case "elapsed":
      return game.since !== undefined && world.time - game.since >= BigInt(condition.ms);
    case "all":
      return condition.of.every((one) => holdsFor(one, world, playing));
    case "any":
      return condition.of.some((one) => holdsFor(one, world, playing));
    case "not":
      return !holdsFor(condition.of, world, playing);
  }
}

const stillPlaying = (game: OpenGame) => game.players.filter(({ status }) => status === "playing");
const plays = (game: OpenGame, personaId: string) =>
  game.players.some((player) => player.personaId === personaId);
const deserted = (game: OpenGame, visitors: GameWorld["visitors"]) =>
  !stillPlaying(game).some((player) =>
    visitors.some(({ personaId }) => personaId === player.personaId),
  );
const mayPlay = ({ players }: GameDeclaration, roles: readonly string[]) =>
  players.roles === undefined || players.roles.some((role) => roles.includes(role));
const runningOf = (games: GamesState | undefined, id: string) =>
  games?.open.filter(({ game }) => game === id) ?? [];
const nextGameId = (games: GamesState | undefined) =>
  `game-${(games?.started ?? []).reduce((sum, { count }) => sum + count, 1)}`;

type Refusal = { readonly ok: false; readonly code: string; readonly reason: string };
const no = (code: string, reason: string): Refusal => ({ ok: false, code, reason });

/** Whether a visitor may do `action`, and what is recorded of it. */
export function decideGame(
  declared: readonly GameDeclaration[] | undefined,
  games: GamesState | undefined,
  who: {
    readonly personaId: string;
    readonly roles: readonly string[];
    readonly visitors: GameWorld["visitors"];
  },
  action: GameAction,
): Refusal | { readonly ok: true; readonly fact: GameFact } {
  const { personaId, roles, visitors } = who;
  const alreadyPlays = (id: string) =>
    runningOf(games, id).some((game) =>
      stillPlaying(game).some((player) => player.personaId === personaId),
    );
  if (action.kind === "game-start") {
    const game = declared?.find(({ id }) => id === action.game);
    if (game?.start.on !== "players") return no("unknown-game", "There is no such game to start.");
    if (!mayPlay(game, roles)) return no("not-allowed", "You may not play this game.");
    if (alreadyPlays(game.id)) return no("already-playing", "You are already playing this game.");
    const running = runningOf(games, game.id);
    if (running.length >= game.atOnce && !running.some((one) => deserted(one, visitors)))
      return no("game-running", "This game is already being played.");
    return {
      ok: true,
      fact: {
        action: "game-start",
        gameId: nextGameId(games),
        game: game.id,
        players: [personaId],
        begins: game.players.min <= 1,
      },
    };
  }
  const { gameId } = action;
  const open = games?.open.find((game) => game.gameId === gameId);
  const game = declared?.find(({ id }) => id === open?.game);
  if (!open || !game) return no("unknown-game", "There is no such game being played.");
  const full = open.players.length >= game.players.max;
  if (action.kind === "game-join") {
    if (!open.invited.includes(personaId))
      return no("not-invited", "Only someone its players invited can join this game.");
    if (!mayPlay(game, roles)) return no("not-allowed", "You may not play this game.");
    if (alreadyPlays(game.id)) return no("already-playing", "You are already playing this game.");
    if (full) return no("game-full", "This game has no room for another player.");
    const begins = open.since === undefined && stillPlaying(open).length + 1 >= game.players.min;
    return { ok: true, fact: { action: "game-join", personaId, gameId, begins } };
  }
  if (!stillPlaying(open).some((player) => player.personaId === personaId))
    return no("not-playing", "You are not playing this game.");
  if (action.kind !== "game-invite")
    return { ok: true, fact: { action: action.kind, personaId, gameId } };
  const invited = action.personaId;
  if (plays(open, invited)) return no("already-playing", "They are already in this game.");
  if (!visitors.some((visitor) => visitor.personaId === invited))
    return no("absent", "They are not in this world.");
  if (full || (open.invited.length >= MAX_GAME_INVITED && !open.invited.includes(invited)))
    return no("game-full", "This game has no room for another player.");
  return { ok: true, fact: { action: "game-invite", personaId, gameId, invited } };
}

const unfinished = (game: GameDeclaration): GameOutcome => ({
  name: "Abandoned",
  says: `${game.name} was left unfinished.`,
  result: "neither",
  others: "neither",
});

/**
 * What follows in the world's games from an act that left the world as `world` shows it: the games
 * that start with it, the points it earned, and the endings it brought. Each fact applies to the
 * games the ones before it left. Endings are asked in the pack's order, and the first that holds ends
 * the game.
 */
export function settleGames(
  declared: readonly GameDeclaration[],
  before: GamesState | undefined,
  world: GameWorld,
  { arrived, happened, mayStop }: GameHappenings,
): { readonly games: GamesState | undefined; readonly facts: readonly GameFact[] } {
  const facts: GameFact[] = [];
  let games = before;
  const record = (fact: GameFact) => {
    games = applyGameFact(games, fact, world.time);
    facts.push(fact);
  };
  if (games?.over !== undefined) return { games, facts };
  const begin = (game: GameDeclaration, players: readonly string[]) =>
    record({
      action: "game-start",
      gameId: nextGameId(games),
      game: game.id,
      players,
      begins: players.length >= game.players.min,
    });
  const end = (
    game: GameDeclaration,
    open: OpenGame,
    ending: string,
    { name, says, result, others }: GameOutcome,
    named: (player: GamePlayer) => boolean,
    { points = 0, stops = false } = {},
  ) => {
    const players = open.players.map((player) => ({
      personaId: player.personaId,
      score: player.score + (named(player) ? points : 0),
      result: player.status === "gave-up" ? game.givingUp.result : named(player) ? result : others,
    }));
    const table = ending === ABANDONED ? undefined : tableAfter(game, games, open, players);
    const spaces = world.visitors.flatMap(({ personaId, spaceId }) =>
      plays(open, personaId) ? [spaceId] : [],
    );
    record({
      action: "game-ended",
      gameId: open.gameId,
      game: game.id,
      ending,
      name,
      says,
      players,
      ...(table && { table }),
      spaces: game.space === undefined ? [...new Set(spaces)] : [game.space],
      ...(stops && mayStop && { stops: true as const }),
    });
  };

  for (const game of declared) {
    const { start, players, space, atOnce } = game;
    const running = runningOf(games, game.id);
    if (start.on === "world" && arrived && mayPlay(game, arrived.roles)) {
      const [open] = running;
      if (!games?.started.some((one) => one.game === game.id)) begin(game, [arrived.personaId]);
      else if (open && open.players.length < players.max && !plays(open, arrived.personaId))
        record({
          action: "game-join",
          personaId: arrived.personaId,
          gameId: open.gameId,
          begins: open.since === undefined && stillPlaying(open).length + 1 >= players.min,
        });
    }
    const by = start.on === "event" ? happened(start.type, start.thing) : undefined;
    if (
      by !== undefined &&
      (running.length < atOnce || running.some((open) => deserted(open, world.visitors)))
    ) {
      const present = world.visitors
        .filter(({ spaceId }) => space === undefined || spaceId === space)
        .map(({ personaId }) => personaId)
        .filter((id) => !running.some((open) => plays(open, id)));
      // Where there is no room for everyone there, whoever did it plays first.
      const taken = [...new Set(present)]
        .sort((one, two) => Number(two === by) - Number(one === by) || (one < two ? -1 : 1))
        .slice(0, players.max);
      if (taken.length >= players.min) begin(game, taken);
    }
    const now = runningOf(games, game.id);
    if (now.length > atOnce) {
      const left = now.find((open) => deserted(open, world.visitors));
      if (left) end(game, left, ABANDONED, unfinished(game), () => false);
    }
  }

  for (const { gameId } of games?.open ?? []) {
    const current = () => games!.open.find((open) => open.gameId === gameId)!;
    const game = declared.find(({ id }) => id === current().game);
    // Its declaration is gone from the pack: nothing can judge it.
    if (!game) continue;
    const { since } = current();
    const playing = stillPlaying(current());
    if (playing.length < (since === undefined ? 1 : game.players.min)) {
      end(game, current(), GAVE_UP, game.givingUp, ({ status }) => status === "gave-up");
      continue;
    }
    if (playing.every(({ agrees }) => agrees)) {
      end(game, current(), AGREED, game.agreeing, () => true);
      continue;
    }
    if (since === undefined) continue;
    const holding = (condition: GameCondition) => {
      const open = current();
      return stillPlaying(open).filter((player) =>
        holdsFor(condition, world, { game: open, player }),
      );
    };
    for (const { id, worth, when } of game.score?.points ?? [])
      for (const { personaId, awarded } of holding(when))
        if (!awarded.includes(id))
          record({ action: "game-points", personaId, gameId, points: id, worth });
    for (const ending of game.endings) {
      const named = holding(ending.when);
      if (named.length < (ending.who === "all" ? playing.length : 1)) continue;
      end(
        game,
        current(),
        ending.id,
        ending,
        ({ personaId }) => named.some((player) => player.personaId === personaId),
        {
          ...(ending.points !== undefined && { points: ending.points }),
          stops: ending.world === "stops",
        },
      );
      break;
    }
    if (games?.over !== undefined) break;
  }
  return { games, facts };
}

/** What an ended game makes of the score its players carry, when the pack carries one. */
function tableAfter(
  game: GameDeclaration,
  games: GamesState | undefined,
  open: OpenGame,
  players: readonly { readonly personaId: string; readonly score: number }[],
): GameTable | undefined {
  const carry = game.score?.carry;
  if (!carry || open.since === undefined) return undefined;
  const before = gameTable(
    games,
    game.id,
    players.map(({ personaId }) => personaId),
  );
  const scores = players.map(({ personaId, score }) => ({
    personaId,
    score: score + (before?.scores.find((entry) => entry.personaId === personaId)?.score ?? 0),
  }));
  const count = (before?.games ?? 0) + 1;
  return {
    games: count,
    scores,
    complete:
      "games" in carry ? count >= carry.games : scores.some(({ score }) => score >= carry.points),
  };
}

/** Whether the pack lets some ending stop the world. */
export const gamesMayStop = (declared: readonly GameDeclaration[] | undefined): boolean =>
  declared?.some(({ endings }) => endings.some(({ world }) => world === "stops")) ?? false;

const about = ({ id, name, about }: GameDeclaration) => ({ id, name, about });

/**
 * The games of a world as one visitor may read them: those they are in, whole; those they were in, as
 * they ended; the ones they are invited to; and the ones a player may start.
 */
export function gamesView(
  declared: readonly GameDeclaration[] = [],
  games: GamesState | undefined,
  personaId: string,
  nameOf: (personaId: string) => string,
) {
  const named = <T extends { readonly personaId: string }>({ personaId: id, ...rest }: T) => ({
    id,
    name: nameOf(id),
    ...rest,
  });
  const tabled = ({ games: played, scores, complete }: GameTable) => ({
    games: played,
    scores: scores.map(named),
    complete,
  });
  const known = (id: string) => declared.find((game) => game.id === id);
  const opened = (games?.open ?? []).flatMap((open) => {
    const game = known(open.game);
    return game ? [{ open, game }] : [];
  });
  const stop = ({ name, result, others }: GameOutcome, by: string, how: string) => ({
    by,
    name,
    how,
    result,
    others,
  });
  return {
    playing: opened
      .filter(({ open }) => plays(open, personaId))
      .map(({ open, game }) => {
        const table = gameTable(
          games,
          game.id,
          open.players.map((player) => player.personaId),
        );
        return {
          id: open.gameId,
          game: about(game),
          status: open.since === undefined ? "gathering" : "playing",
          players: open.players.map(({ awarded: _awarded, ...player }) => named(player)),
          invited: open.invited.map((id) => ({ id, name: nameOf(id) })),
          // No game has turns yet (issue 1990 and its sides): nobody's is it.
          turn: null,
          ...(game.score && {
            score: {
              name: game.score.name,
              ...(game.score.carry && { until: game.score.carry }),
              ...(table && { table: tabled(table) }),
            },
          }),
          endsWhen: [
            ...game.endings.map((ending) => stop(ending, "goal", ending.how)),
            stop(
              game.givingUp,
              "giving-up",
              `Fewer than ${game.players.min} of its players are left, the others having given up.`,
            ),
            stop(game.agreeing, "agreeing", "Everyone still playing agrees to stop."),
          ],
        };
      }),
    ended: (games?.ended ?? [])
      .filter(({ players }) => players.some((player) => player.personaId === personaId))
      .map(({ gameId, game, ending, name, says, players, table, at }) => ({
        id: gameId,
        game: { id: game, name: known(game)?.name ?? game },
        ending,
        name,
        says,
        at: at.toString(),
        players: players.map(named),
        ...(table && { table: tabled(table) }),
      })),
    invitations: opened
      .filter(({ open }) => open.invited.includes(personaId))
      .map(({ open, game }) => ({
        id: open.gameId,
        game: about(game),
        players: open.players.map(({ personaId: id }) => ({ id, name: nameOf(id) })),
      })),
    mayStart: declared
      .filter(({ start }) => start.on === "players")
      .map((game) => ({
        ...about(game),
        players: { min: game.players.min, max: game.players.max },
      })),
    over: games?.over ?? null,
  };
}

export const gamesFamily: VisitorFamily<"games"> = { id: "games" };
