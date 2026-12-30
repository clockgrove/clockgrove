import {
  ABANDONED,
  type AccountEvidence,
  applyGameFact,
  currentHint,
  type EndedGame,
  entityIsActive,
  GAME_ENDINGS_KEPT,
  type GameCondition,
  type GameDeclaration,
  type GameEnding,
  type GameFact,
  type GameHintLevel,
  type GameOptionAction,
  type GameOutcome,
  type GamePerson,
  type GamePlayer,
  type GamesState,
  type GameTable,
  gameActs,
  gameOptions,
  gameStarting,
  gameTableKey,
  MAX_GAME_INVITED,
  type OpenGame,
  type PrivateHoldings,
  personOf,
  roundClosed,
  samePerson,
  type WorldEntity,
  type WorldState,
} from "@clockgrove/domain";
import { isAsh, usableCondition, usableResource } from "../ash.js";
import {
  characterSeat,
  type GameMove,
  leaveRound,
  quitting,
  settleMoves,
  settleTurn,
  turnView,
  unfinished,
} from "../game-turns.js";
import { closeLateRound, lastRound } from "../sealed-rounds.js";

export type { GameMove } from "../game-turns.js";

import type { VisitorFamily } from "../family.js";
import { admission, choices, ownStart } from "../game-starts.js";
import { type HintSight, perceivedGoal } from "../hint-goals.js";

export {
  applyPlayerStart,
  availableStarts,
  choices as gameChoices,
  placePlayer,
} from "../game-starts.js";

declare module "../family.js" {
  interface VisitorFamilies {
    games: true;
  }
}

/** What a player does about a game, beside playing it. */
export type GameAction =
  | GameOptionAction
  | {
      readonly kind: "game-start";
      readonly startId?: string;
      readonly sideId?: string;
      readonly game: string;
    }
  | {
      readonly kind: "game-invite";
      readonly sideId?: string;
      readonly gameId: string;
      readonly personaId: string;
    }
  | { readonly kind: "game-join"; readonly startId?: string; readonly gameId: string }
  | { readonly kind: "game-give-up" | "game-agree"; readonly gameId: string };

const isOptionAction = (action: GameAction): action is GameOptionAction =>
  gameActs.some((act) => act.kind === action.kind);

/** The world as a game's conditions read it. */
export interface GameWorld {
  readonly elements?: WorldState["elements"];
  /** Physical causes only. A scheduled act does not count as a player move. */
  readonly residentActs?: GameWorld["evidence"];
  readonly agreement?: EndedGame["source"];
  readonly eventSequence?: (eventId: string) => string | undefined;
  readonly evidence?: readonly (GamePerson &
    (
      | { is: "sensed"; thing: string }
      | { is: "sensed" | "sound-stopped" | "sound-returned"; sound: string }
      | {
          is: "acted";
          act: string;
          eventId?: string;
          sequence?: string;
          departure?: { eventId: string; sequence: string };
          thing?: string;
          container?: string;
          space?: string;
        }
    ))[];
  readonly holdings?: PrivateHoldings;
  readonly moves?: readonly GameMove[];
  /** The moves are a settled round's orders: each is settled before the next, as if sent alone. */
  readonly inOrder?: boolean;
  readonly present?: (who: GamePerson) => boolean;
  readonly departed?: (who: GamePerson, space: string) => boolean;
  readonly wallTime?: () => bigint;
  readonly earnRound?: (lengthMs: number) => void;
  readonly time: bigint;
  readonly thing: (id: string) => WorldEntity | undefined;
  /** The visitors in the world, each where they stand. */
  readonly visitors: readonly (GamePerson & { readonly spaceId: string })[];
  /** Hands are a persona's, whoever uses it. */
  readonly holds: (personaId: string, thing: string) => boolean;
  /** A committed restoration, reported by the journal writer. */
  readonly restored?: boolean;
  /** What the player's client claimed of the act that left the world so, when it claimed anything. */
  readonly tried?: GameTry;
  /** Tests taken in the acts done for players during this step. */
  readonly responseTries?: readonly GameTry[];
  /** Deals what these games call for, once every start is settled, and finds what each player holds. */
  readonly dealt?: (games: GamesState | undefined) => PiecesOf;
}

export type GameTry = Extract<GameFact, { readonly action: "game-try" }>;

/** The pieces a player holds unseen in a game; `undefined` when they have no hand to ask of. */
type PiecesOf = (player: GamePerson, game: OpenGame) => ReadonlySet<string> | undefined;

/** What just happened, as the declared starts read it. */
export interface GameHappenings {
  readonly actor?: GamePerson;
  readonly cause?: {
    readonly event?: { id: string; sequence: string };
    readonly act: string;
    readonly commandId: string;
  };
  /** The world time the act began at: that of the world's birth, for its first. */
  readonly from: bigint;
  /** Whoever came into the world with the act. */
  readonly arrived?: { readonly person: GamePerson; readonly roles: readonly string[] };
  /**
   * Whoever did what starts a game that starts on an event, `null` for the world itself, or
   * `undefined` when it did not happen.
   */
  readonly happened: (game: string) => GamePerson | null | undefined;
  /** Whether an ending may stop this world. */
  readonly mayStop: boolean;
}

type Playing = {
  readonly move?: readonly string[];
  readonly game: OpenGame;
  readonly player: GamePlayer;
  readonly pieces: PiecesOf | undefined;
};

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

/** Whether the condition asks for a piece, which nobody can be asked for before they are dealt. */
function asksForPiece(condition: GameCondition): boolean {
  if (condition.is === "all" || condition.is === "any") return condition.of.some(asksForPiece);
  if (condition.is === "not") return asksForPiece(condition.of);
  return condition.is === "player-holds-piece";
}

function withStartPiece(dealt: PiecesOf | undefined): PiecesOf {
  return (player, open) => {
    const hand = dealt?.(player, open);
    const role = ownStart(open, player)?.holding;
    return role ? new Set([...(hand ?? []), role.id]) : hand;
  };
}

/** Check the acting player's conditions against the locked state before the act. */
export function gameActRefusal(
  declaration: GameDeclaration,
  game: OpenGame,
  player: GamePlayer,
  world: GameWorld,
  held: PiecesOf | undefined,
  act: string,
  pile?: string,
  move?: readonly string[],
) {
  const pieces = withStartPiece(held);
  for (const rule of declaration.actRules ?? []) {
    if (rule.act !== act || (rule.pile !== undefined && rule.pile !== pile)) continue;
    if (!holdsFor(rule.when, world, { player, game, pieces, ...(move && { move }) }))
      return {
        code: "game-rule",
        reason: "That move does not meet the conditions of this game.",
        ruleId: rule.id,
      };
  }
  return undefined;
}

function matchingActs(
  condition: Extract<GameCondition, { is: "acted" }>,
  world: GameWorld,
  player: GamePerson,
) {
  return (
    world.evidence?.filter(
      (fact) =>
        fact.is === "acted" &&
        samePerson(player, fact) &&
        fact.act === condition.act &&
        (condition.thing === undefined || condition.thing === fact.thing),
    ) ?? []
  );
}

function holdsFor(condition: GameCondition, world: GameWorld, playing: Playing): boolean {
  const { player, game, pieces } = playing;
  const present = (id: string) => {
    if (isAsh(world, id)) return undefined;
    const thing = world.thing(id);
    return thing !== undefined && entityIsActive(thing) ? thing : undefined;
  };
  switch (condition.is) {
    case "account-held":
      return game.accountHeld === true;
    case "thing-in":
      return present(condition.thing)?.spaceId === condition.space;
    case "thing-inside":
      return (
        present(condition.thing) !== undefined &&
        inside(world, condition.thing, condition.container)
      );
    case "thing-state":
      if (condition.state === "burning") return present(condition.thing)?.burning === true;
      return condition.state === "gone"
        ? present(condition.thing) === undefined
        : usableCondition(world, present(condition.thing))?.[condition.state] === true;
    case "amount": {
      const held = usableResource(world, present(condition.thing))?.quantity ?? 0;
      return held >= (condition.atLeast ?? 0) && held <= (condition.atMost ?? held);
    }
    case "player-in":
      if (samePerson(player, characterSeat(player.personaId)))
        return present(player.personaId)?.spaceId === condition.space;
      return world.visitors.some(
        (visitor) => samePerson(visitor, player) && visitor.spaceId === condition.space,
      );
    case "player-holds": {
      const thing = present(condition.thing);
      if (!thing) return false;
      if (samePerson(player, characterSeat(player.personaId)))
        return thing.heldBy?.kind === "character" && thing.heldBy.objectId === player.personaId;
      return world.holds(player.personaId, condition.thing);
    }
    case "move-is":
      return (
        playing.move?.length === condition.pieces.length &&
        condition.pieces.every((id) => playing.move?.includes(id))
      );
    case "player-laid":
      return (
        world.holdings?.some(
          (deck) =>
            deck.gameId === game.gameId &&
            deck.table?.some(
              (card) =>
                card.pile === condition.pile &&
                card.piece === condition.piece &&
                samePerson(card.by, player),
            ),
        ) === true
      );
    case "player-holds-piece":
      return pieces?.(player, game)?.has(condition.piece) === true;
    case "acted":
      return matchingActs(condition, world, player).length > 0;
    case "earned":
      return player.awarded.includes(condition.point);
    case "sensed":
    case "sound-stopped":
    case "sound-returned":
    case "dropped":
      return (
        world.evidence?.some((fact) => {
          if (!samePerson(player, fact)) return false;
          if (condition.is === "dropped")
            return (
              fact.is === "acted" &&
              fact.act === "drop" &&
              fact.thing === condition.thing &&
              (condition.space === undefined || condition.space === fact.space)
            );
          return (
            fact.is === condition.is &&
            ("sound" in condition
              ? "sound" in fact && condition.sound === fact.sound
              : "thing" in fact && condition.thing === fact.thing)
          );
        }) === true
      );
    case "score":
      return player.score >= condition.atLeast;
    case "elapsed": {
      const from = game.from ?? game.since;
      return from !== undefined && world.time - from >= BigInt(condition.ms);
    }
    case "tried": {
      const matches = (tried: GameTry) =>
        tried.gameId === game.gameId &&
        samePerson(tried, player) &&
        tried.test === condition.test &&
        tried.result === condition.result;
      return (
        (world.tried !== undefined && matches(world.tried)) ||
        world.responseTries?.some(matches) === true
      );
    }
    case "chosen":
      return (
        game.chosen?.some(
          ({ phase, results }) =>
            phase === condition.phase &&
            results.some(
              ({ option, by }) =>
                (condition.option === undefined || option === condition.option) &&
                (by === undefined || samePerson(by, player) !== (condition.who === "another")),
            ),
        ) === true
      );
    case "all":
      return condition.of.every((one) => holdsFor(one, world, playing));
    case "any":
      return condition.of.some((one) => holdsFor(one, world, playing));
    case "not":
      return !holdsFor(condition.of, world, playing);
  }
}

const stillPlaying = (game: OpenGame) => game.players.filter(({ status }) => status === "playing");
const plays = (game: OpenGame, person: GamePerson) =>
  game.players.some((player) => samePerson(player, person));
const deserted = (game: OpenGame, visitors: GameWorld["visitors"]) =>
  !game.sides &&
  !game.turn?.holder &&
  !game.turn?.waits &&
  !stillPlaying(game).some((player) => visitors.some((visitor) => samePerson(visitor, player)));
/** Whether one more player is enough of them for play to begin. */
const beginsWithOneMore = (game: GameDeclaration, open: OpenGame) =>
  open.since === undefined && stillPlaying(open).length + 1 >= game.players.min;
const mayPlay = ({ players }: GameDeclaration, roles: readonly string[]) =>
  (players.guests !== false || !roles.includes("world-guest")) &&
  (players.roles === undefined || players.roles.some((role) => roles.includes(role)));
const runningOf = (games: GamesState | undefined, id: string) =>
  games?.open.filter(({ game }) => game === id) ?? [];
const alreadyPlays = (running: readonly OpenGame[], person: GamePerson) =>
  running.some((game) => stillPlaying(game).some((player) => samePerson(player, person)));
const nextGameId = (games: GamesState | undefined) =>
  `game-${(games?.started ?? []).reduce((sum, { count }) => sum + count, 1)}`;

type Refusal = { readonly ok: false; readonly code: string; readonly reason: string };
const no = (code: string, reason: string): Refusal => ({ ok: false, code, reason });

/** Fill empty sides first, counting outstanding offers when choosing a default. */
function seatFor(open: OpenGame, requested?: string) {
  const load = (id: string) =>
    [...open.players, ...open.invited].filter((one) => one.sideId === id).length;
  return open.sides
    ?.filter(
      (side) =>
        (requested === undefined || side.id === requested) &&
        side.departure?.effect !== "hold" &&
        side.departure?.effect !== "dissolve" &&
        open.players.filter((one) => one.sideId === side.id).length < side.capacity,
    )
    .sort((a, b) => load(a.id) - load(b.id))[0];
}

/** Whether a visitor may do `action`, and what is recorded of it. */
export function decideGame(
  declared: readonly GameDeclaration[] | undefined,
  games: GamesState | undefined,
  who: GamePerson & {
    readonly roles: readonly string[];
    readonly visitors: GameWorld["visitors"];
  },
  action: GameAction,
  evidence?: AccountEvidence,
  sight?: HintSight,
): Refusal | { readonly ok: true; readonly says?: string; readonly fact: GameFact } {
  const { roles, visitors } = who;
  const person = personOf(who);
  if (action.kind === "game-start") {
    const game = declared?.find(({ id }) => id === action.game);
    if (game?.start.on !== "players") return no("unknown-game", "There is no such game to start.");
    if (!mayPlay(game, roles)) return no("not-allowed", "You may not play this game.");
    const running = runningOf(games, game.id);
    if (alreadyPlays(running, person))
      return no("already-playing", "You are already playing this game.");
    const refused = admission(game, person, action.startId);
    if (refused) return refused;
    const side =
      action.sideId === undefined
        ? game.sides?.[0]
        : game.sides?.find((one) => one.id === action.sideId);
    if (action.sideId !== undefined && !side) return no("not-allowed", "There is no such side.");
    if (running.length >= game.atOnce && !running.some((one) => deserted(one, visitors)))
      return no("game-running", "This game is already being played.");
    return {
      ok: true,
      fact: {
        action: "game-start",
        gameId: nextGameId(games),
        game: game.id,
        ...gameStarting(game),
        players: [side ? { ...person, sideId: side.id } : person],
        begins: game.players.min <= 1,
      },
    };
  }
  const { gameId } = action;
  const open = games?.open.find((game) => game.gameId === gameId);
  const game = declared?.find(({ id }) => id === open?.game);
  const over = "round" in action && games?.ended.find((one) => one.gameId === gameId);
  // How a game ended is for whoever was in it (`gamesView`).
  if (over && over.players.some((one) => samePerson(one, person)))
    return no("round-closed", `That game has ended. ${over.says}`);
  if (!open || !game) return no("unknown-game", "There is no such game being played.");
  const full = open.players.length >= game.players.max;
  if (action.kind === "game-join") {
    const invitation = open.invited.find((one) => samePerson(one, person));
    if (!invitation)
      return no("not-invited", "Only someone its players invited can join this game.");
    if (!mayPlay(game, roles)) return no("not-allowed", "You may not play this game.");
    if (alreadyPlays(runningOf(games, game.id), person))
      return no("already-playing", "You are already playing this game.");
    const refused = admission(game, person, action.startId, open);
    if (refused) return refused;
    if (full || (open.sides && !seatFor(open, invitation.sideId)))
      return no("game-full", "This game has no room for another player.");
    return {
      ok: true,
      fact: { action: "game-join", ...invitation, gameId, begins: beginsWithOneMore(game, open) },
    };
  }

  const member = stillPlaying(open).find((player) => samePerson(player, person));
  if (!member) return no("not-playing", "You are not playing this game.");
  const kind = action.kind;
  if (isOptionAction(action)) {
    return (
      gameActs
        .find((act) => act.kind === kind)
        ?.decide(game, open, member, action, evidence, (point) =>
          perceivedGoal(game, member, point, sight),
        ) ?? no("not-allowed", "You may not play this game.")
    );
  }
  if (action.kind !== "game-invite")
    return { ok: true, fact: { action: action.kind, ...person, gameId } };
  const named = visitors.filter(({ personaId }) => personaId === action.personaId);
  // The last player can arrange a handover before leaving. Joining still requires a vacancy.
  const successor =
    open.players.length === 1 && (action.sideId === undefined || action.sideId === member.sideId)
      ? open.sides?.find((side) => side.id === member.sideId && side.onAbandon.kind === "invite")
      : undefined;
  const side = seatFor(open, action.sideId) ?? successor;
  if (!side && (open.sides || action.sideId !== undefined))
    return no("game-full", "There is no seat on that side.");
  const invited = named
    .filter((visitor) => !plays(open, visitor))
    .map((visitor) => ({
      ...personOf(visitor),
      ...(side && { sideId: side.id }),
    }));
  if (!invited.length)
    return named.length || open.players.some(({ personaId }) => personaId === action.personaId)
      ? no("already-playing", "They are already in this game.")
      : no("absent", "They are not in this world.");
  const waiting = open.invited.filter((one) => !invited.some((also) => samePerson(one, also)));
  if ((full && !successor) || waiting.length + invited.length > MAX_GAME_INVITED)
    return no("game-full", "This game has no room for another player.");
  return { ok: true, fact: { action: "game-invite", ...person, gameId, invited } };
}

// A single settlement can include several acts with different performers and audiences.
function contributionSource(
  world: GameWorld,
  ending: Pick<GameEnding, "when" | "who">,
  named: readonly GamePlayer[],
  game: OpenGame,
  pieces: PiecesOf | undefined,
): EndedGame["source"] {
  if (ending.when.is === "elapsed") return world.agreement;
  const evidence = [...(world.evidence ?? []), ...(world.residentActs ?? [])];
  if (!evidence.length) return undefined;
  // An alternative needs the first successful contribution, a conjunction needs the last.
  const completing = (all: boolean, indices: number[]) => {
    const found = indices.filter((index) => index >= 0);
    return found.length ? (all ? Math.max(...found) : Math.min(...found)) : -1;
  };
  function contribution(condition: GameCondition, playing: Playing, positive = true): number {
    if (condition.is === "not") return contribution(condition.of, playing, !positive);
    if (condition.is === "all" || condition.is === "any") {
      return completing(
        (condition.is === "all") === positive,
        condition.of
          .filter((child) => holdsFor(child, world, playing) === positive)
          .map((child) => contribution(child, playing, positive)),
      );
    }
    return evidence.findIndex((fact) => {
      if (fact.is !== "acted" || !fact.eventId) return false;
      if ("thing" in condition && condition.thing !== undefined && condition.thing !== fact.thing)
        return false;
      // World conditions can be completed by another player in the same round.
      switch (condition.is) {
        case "thing-inside":
          return positive
            ? fact.act === "placeInContainer" &&
                fact.container !== undefined &&
                (fact.container === condition.container ||
                  inside(world, fact.container, condition.container))
            : fact.act === "removeFromContainer";
        case "thing-in":
          return fact.act === "move"
            ? (fact.space === condition.space) === positive
            : fact.act === "drop" || fact.act === "resident.dropped";
        case "thing-state":
        case "amount":
          return true;
      }
      if (!samePerson(playing.player, fact)) return false;
      switch (condition.is) {
        case "acted":
          return fact.act === condition.act;
        case "dropped":
          return (
            fact.act === "drop" && (condition.space === undefined || condition.space === fact.space)
          );
        case "player-in":
          return fact.act === "move";
        case "chosen":
        case "elapsed":
          return false;
        default:
          return true;
      }
    });
  }
  const index = completing(
    ending.who === "all",
    named.map((player) => contribution(ending.when, { game, player, pieces })),
  );
  return actSource(world, evidence[index]);
}

function actSource(
  world: GameWorld,
  fact: NonNullable<GameWorld["evidence"]>[number] | undefined,
): EndedGame["source"] {
  if (fact?.is !== "acted" || !fact.eventId) return undefined;
  const sequence = fact.sequence ?? world.eventSequence?.(fact.eventId);
  return sequence
    ? {
        ...personOf(fact),
        act: fact.act,
        eventId: fact.eventId,
        sequence,
        ...(fact.departure && { departure: fact.departure }),
      }
    : undefined;
}

/** The table with this key, wherever it is kept; `undefined` when nobody has added to one. */
export type FindTable = (key: string) => GameTable | undefined;

/** The running table a game between exactly these players adds to, if they have one. */
function runningTable(
  games: GamesState | undefined,
  key: string,
  recall: FindTable,
): GameTable | undefined {
  const table =
    games?.tables.find((one) => one.key === key) ?? (games?.forgotten ? recall(key) : undefined);
  return table?.complete ? undefined : table;
}

/**
 * What follows in the world's games from an act that left the world as `world` shows it: the claim made
 * of it (`tried`), the games that start with it, the points it earned, and the endings it brought. Each fact applies to the
 * games the ones before it left. The game a claim names is settled first, so that no other game's
 * ending, which stops only some worlds, decides what the claim comes to. Endings are asked in the
 * pack's order, and the first that holds ends the game. `tableOf` finds a carried table the state no
 * longer keeps.
 */
export function settleGames(
  declared: readonly GameDeclaration[],
  before: GamesState | undefined,
  world: GameWorld,
  { from, arrived, happened, mayStop, actor, cause }: GameHappenings,
  tableOf: FindTable,
): { readonly games: GamesState | undefined; readonly facts: readonly GameFact[] } {
  const facts: GameFact[] = [];
  let games = before;
  const record = (fact: GameFact) => {
    games = applyGameFact(games, fact, world.time);
    facts.push(fact);
  };
  if (games?.over !== undefined) return { games, facts };
  const tries = [...(world.tried ? [world.tried] : []), ...(world.responseTries ?? [])];
  for (const tried of tries) record(tried);
  const source = actor &&
    cause?.event && {
      eventId: cause.event.id,
      sequence: cause.event.sequence,
      ...personOf(actor),
      act: cause.act,
    };
  const credit = (
    gameId: string,
    player: GamePerson,
    says: string,
    shared?: boolean,
    by = source,
    when?: GameCondition,
  ) => {
    const tried = tries.find(
      (one) =>
        one.gameId === gameId &&
        samePerson(one, player) &&
        (when?.is !== "tried" || (one.test === when.test && one.result === when.result)),
    );
    // The turn names the public move (e.g. take) that the physical act implements.
    const performer =
      source && by && by.eventId === source.eventId && samePerson(source, by) ? source : by;
    const direct =
      actor && samePerson(player, actor) && cause && (!performer || samePerson(performer, actor));
    return {
      says,
      at: world.time.toString(),
      ...(direct && cause ? { act: cause.act, commandId: cause.commandId } : { act: "world" }),
      ...(tried && { skill: { test: tried.test, result: tried.result } }),
      ...(performer && (shared || !direct) && { source: performer }),
    };
  };
  const end = (
    game: GameDeclaration,
    open: OpenGame,
    ending: string,
    {
      name,
      says,
      result,
      others,
      world: goesOn,
      carryover,
      points,
      when,
    }: GameOutcome & Partial<Pick<GameEnding, "carryover" | "points" | "when">>,
    named: (player: GamePlayer) => boolean,
    endingSource = source,
  ) => {
    // Undo reads game-points facts. A final bonus is separate from a once-only point even if their ids coincide.
    if (points && when)
      for (const player of open.players)
        if (named(player))
          record({
            action: "game-points",
            ...personOf(player),
            gameId: open.gameId,
            points: ending,
            when,
            ending: true,
            worth: points,
            credit: credit(open.gameId, player, says, game.score?.shared, endingSource),
          });
    const final = points ? games!.open.find((one) => one.gameId === open.gameId)! : open;
    const players = final.players.map((player) => ({
      ...personOf(player),
      ...(player.sideId && { sideId: player.sideId }),
      ...(player.assisted && { assisted: true as const }),
      score: player.score,
      result: player.status === "gave-up" ? game.givingUp.result : named(player) ? result : others,
    }));
    // An act can both finish a turn and win, or settle a round and win. Nobody is up in a game that ended.
    const index = facts.findIndex(
      (fact) =>
        fact.action === "game-turn" &&
        fact.gameId === open.gameId &&
        (fact.beginsTurn || fact.news),
    );
    const last = facts[index];
    if (last?.action === "game-turn") {
      const { beginsTurn: _notice, news: _news, ...progress } = last;
      facts[index] = progress;
    }
    const table =
      ending === ABANDONED ? undefined : tableAfter(game, games, open, players, tableOf);
    const spaces = world.visitors.flatMap((visitor) =>
      plays(open, visitor) ? [visitor.spaceId] : [],
    );
    record({
      action: "game-ended",
      ...(endingSource && players.length > 1 && { source: endingSource }),
      ...(open.revealKnowledge && open.since !== undefined && { revealKnowledge: true as const }),
      ...(carryover && { carryover }),
      gameId: open.gameId,
      game: game.id,
      ending,
      name,
      says,
      players,
      ...(table && { table }),
      spaces: game.space === undefined ? [...new Set(spaces)] : [game.space],
      ...(goesOn === "stops" && mayStop && { stops: true as const }),
    });
  };

  for (const game of declared) {
    const { start, players, space, atOnce } = game;
    const running = runningOf(games, game.id);
    if (start.on === "world") {
      if (!games?.started.some((one) => one.game === game.id))
        record({
          ...gameStarting(game),
          action: "game-start",
          gameId: nextGameId(games),
          game: game.id,
          players: [],
          begins: false,
          from: from.toString(),
        });
      const [open] = runningOf(games, game.id);
      if (
        open &&
        arrived &&
        mayPlay(game, arrived.roles) &&
        open.players.length < players.max &&
        !plays(open, arrived.person)
      )
        record({
          action: "game-join",
          ...arrived.person,
          gameId: open.gameId,
          begins: beginsWithOneMore(game, open),
        });
    }
    const by = start.on === "event" ? happened(game.id) : undefined;
    if (
      by !== undefined &&
      (running.length < atOnce || running.some((open) => deserted(open, world.visitors)))
    ) {
      const first = (one: GamePerson) => by !== null && samePerson(one, by);
      const order = ({ personaId, worldMembershipId }: GamePerson) =>
        `${personaId} ${worldMembershipId}`;
      // Where there is no room for everyone there, whoever did it plays first.
      const taken = world.visitors
        .filter(({ spaceId }) => space === undefined || spaceId === space)
        .map(personOf)
        .filter((one) => !alreadyPlays(running, one))
        .sort(
          (one, two) =>
            Number(first(two)) - Number(first(one)) || (order(one) < order(two) ? -1 : 1),
        )
        .slice(0, players.max - (game.turns?.characters?.length ?? 0));
      if (taken.length && taken.length + (game.turns?.characters?.length ?? 0) >= players.min)
        record({
          ...gameStarting(game),
          action: "game-start",
          gameId: nextGameId(games),
          game: game.id,
          players: taken,
          begins: true,
        });
    }
    const now = runningOf(games, game.id);
    if (now.length > atOnce) {
      const left = now.find((open) => deserted(open, world.visitors));
      if (left) end(game, left, ABANDONED, unfinished(game), () => false);
    }
  }

  const dealtPieces = world.dealt?.(games);
  const pieces = withStartPiece(dealtPieces);
  const claimed = new Set(tries.map((one) => one.gameId));
  const claimedFirst = (games?.open ?? []).toSorted(
    (one, two) => Number(claimed.has(two.gameId)) - Number(claimed.has(one.gameId)),
  );
  for (const { gameId } of claimedFirst) {
    const current = () => games!.open.find((open) => open.gameId === gameId)!;
    const game = declared.find(({ id }) => id === current().game);
    // Its declaration is gone from the pack: nothing can judge it.
    if (!game) continue;

    if (
      world.restored &&
      actor &&
      game.restoreCountsAsHelp &&
      current().players.some((p) => samePerson(p, actor) && !p.assisted)
    )
      record({ action: "game-assisted", gameId, ...personOf(actor) });
    const characters = game.turns?.characters ?? [];
    const character = (who: GamePerson) =>
      characters.some(({ actorId }) => samePerson(who, characterSeat(actorId)));
    if (current().players.length)
      for (const { actorId } of characters) {
        const seat = characterSeat(actorId);
        if (current().players.some((one) => samePerson(one, seat))) continue;
        const side = seatFor(current());
        if (side)
          record({
            action: "game-invite",
            gameId,
            ...personOf(current().players[0]!),
            invited: [{ ...seat, sideId: side.id }],
          });
        record({
          action: "game-join",
          ...(side && { sideId: side.id }),
          gameId,
          ...seat,
          begins: beginsWithOneMore(game, current()),
        });
      }
    closeLateRound(current(), world.wallTime, record);
    const moves = world.moves?.filter((move) => move.gameId === gameId) ?? [];
    // Whoever left between two of the moves leaves in their place among them, if any are settled below.
    const inPlace = !roundClosed(current()) && current().since !== undefined;
    const went = (who: GamePerson) => moves.some((move) => move.leaves && samePerson(move, who));
    if (!inPlace)
      for (const player of stillPlaying(current()).filter(went))
        record({ action: "game-give-up", gameId, ...personOf(player) });
    if (game.turns?.leaveOnExit && game.space && world.departed)
      for (const player of stillPlaying(current()))
        if (
          !went(player) &&
          (character(player)
            ? world.thing(player.personaId)?.spaceId !== game.space
            : world.departed(player, game.space))
        )
          record({ action: "game-give-up", gameId, ...personOf(player) });
    leaveRound(current(), moves, record);
    for (const option of gameOptions) option.settle?.(game, current(), world.time, actor, record);
    // What a closed round holds is settled first, though its players have left or agreed to stop since.
    if (roundClosed(current())) continue;
    const quit = () => {
      const how = quitting(game, current());
      if (how) end(game, current(), how.ending, how.outcome, how.named);
      return how !== undefined || !current().players.length;
    };
    if (quit() || current().since === undefined) continue;
    if (game.turns) {
      const turning = [
        (who: GamePerson) => character(who) || (world.present?.(who) ?? true),
        world.wallTime,
        record,
      ] as const;
      const earned =
        world.inOrder && moves.length
          ? settleMoves(game, current(), moves, world.time, ...turning)
          : settleTurn(game, current(), moves, ...turning);
      if (earned && mayStop && declared.length === 1 && game.start.on === "world")
        world.earnRound?.(earned);
    }
    // A character may have agreed to stop, or a player left between two of the moves.
    if (game.turns && quit()) continue;
    const holding = (condition: GameCondition) => {
      const open = current();
      const dealt = asksForPiece(condition);
      return stillPlaying(open).filter(
        (player) =>
          (!dealt || pieces?.(player, open) !== undefined) &&
          holdsFor(condition, world, { game: open, player, pieces }),
      );
    };
    for (const { id, worth, when, says, repeat, group, bank } of game.score?.points ?? []) {
      if (group && current().groupAwards?.includes(id)) continue;
      const eligible = holding(when);
      let earner = actor;
      // Combined commands retain each act's performer in order, even when the sender differs.
      if (bank && when.is === "thing-inside") {
        if (world.thing(when.thing)?.containment?.containerId !== when.container) continue;
        earner = world.evidence?.find(
          (fact) =>
            fact.is === "acted" &&
            fact.act === "placeInContainer" &&
            fact.thing === when.thing &&
            fact.container === when.container,
        );
      } else if (group) {
        earner =
          world.evidence?.find(
            (fact) =>
              fact.is === "acted" &&
              (when.is !== "acted" ||
                (fact.act === when.act &&
                  (when.thing === undefined || fact.thing === when.thing))) &&
              eligible.some((player) => samePerson(player, fact)),
          ) ?? actor;
      }
      for (const player of eligible) {
        if (group && (!earner || !samePerson(player, earner))) continue;
        if (!repeat && player.awarded.includes(id)) continue;
        // Two orders may be seen by different people, even for the same point.
        const sources =
          repeat && when.is === "acted"
            ? matchingActs(when, world, player).map((fact) => actSource(world, fact))
            : [contributionSource(world, { when, who: "any" }, [player], current(), pieces)];
        for (const by of sources)
          record({
            ...(group && { group }),
            action: "game-points",
            ...personOf(player),
            gameId,
            points: id,
            when,
            worth,
            credit: credit(gameId, player, says ?? game.score!.name, game.score?.shared, by, when),
          });
      }
    }
    for (const ending of game.endings) {
      const named = holding(ending.when);
      if (named.length < (ending.who === "all" ? stillPlaying(current()).length : 1)) continue;
      end(
        game,
        current(),
        ending.id,
        ending,
        (player) =>
          named.some((one) =>
            player.sideId ? one.sideId === player.sideId : samePerson(one, player),
          ),
        ending.when.is === "score" || ending.when.is === "earned"
          ? facts.findLast(
              (fact): fact is Extract<GameFact, { action: "game-points" }> =>
                fact.action === "game-points" &&
                fact.gameId === gameId &&
                named.some((player) => samePerson(fact, player)) &&
                (ending.when.is !== "earned" || fact.points === ending.when.point),
            )?.credit?.source
          : contributionSource(world, ending, named, current(), pieces),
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
  players: readonly (GamePerson & { readonly score: number })[],
  tableOf: FindTable,
): GameTable | undefined {
  const carry = game.score?.carry;
  if (!carry || open.since === undefined) return undefined;
  const key = gameTableKey(game.id, players);
  const before = runningTable(games, key, tableOf);
  const scores = players.map((player) => {
    const prior = before?.scores.find((one) => samePerson(one, player));
    return {
      ...personOf(player),
      score: player.score + (prior?.score ?? 0),
      parts: [...(prior?.parts ?? []), { fromGameId: open.gameId, worth: player.score }].slice(
        -GAME_ENDINGS_KEPT,
      ),
    };
  });
  const count = (before?.games ?? 0) + 1;
  return {
    key,
    fromGameId: open.gameId,
    games: count,
    scores,
    complete:
      "games" in carry ? count >= carry.games : scores.some(({ score }) => score >= carry.points),
  };
}

/** Whether the pack lets some ending stop the world. */
export const gamesMayStop = (declared: readonly GameDeclaration[] | undefined): boolean =>
  declared?.some(({ endings, givingUp, agreeing }) =>
    [...endings, givingUp, agreeing].some(({ world }) => world === "stops"),
  ) ?? false;

/** The carried tables `person`'s games are at that the state no longer keeps, by key. */
export const forgottenTables = (
  declared: readonly GameDeclaration[] = [],
  games: GamesState | undefined,
  person: GamePerson,
): readonly string[] =>
  (games?.forgotten ? games.open : []).flatMap((open) => {
    const carried = declared.find(({ id }) => id === open.game)?.score?.carry;
    const key = carried && plays(open, person) && gameTableKey(open.game, open.players);
    return key && !games?.tables.some((table) => table.key === key) ? [key] : [];
  });

/** Select the player's written hint or request a walkthrough only for their current game. */
export function gameHint(
  declared: readonly GameDeclaration[] = [],
  games: GamesState | undefined,
  person: GamePerson,
  level: GameHintLevel,
  gameId?: string,
  walkthrough?: (game: GameDeclaration, open: OpenGame) => string | undefined,
  sight?: HintSight,
) {
  const mine = (games?.open ?? []).flatMap((open) => {
    const game = declared.find(({ id }) => id === open.game);
    const player = stillPlaying(open).find((one) => samePerson(one, person));
    return game && player && (gameId === undefined || open.gameId === gameId)
      ? [{ open, game, player }]
      : [];
  });
  if (!mine.length) return no("not-playing", "You are not playing a game here to be helped with.");
  for (const { open, game, player } of mine) {
    const hint = currentHint(game, player, level, (point) =>
      perceivedGoal(game, player, point, sight),
    );
    if (!hint) continue;
    const fallback = game.hintFallback ?? "Take another look around.";
    const text = hint.withheld
      ? undefined
      : game.walkthroughHints
        ? walkthrough?.(game, open)
        : hint.text;
    return {
      ok: true as const,
      fallback,
      ...(text === undefined && {
        incomplete: true,
        reason: hint.withheld ? "prerequisite" : "inexpressible",
      }),
      ...(player.hintCharges && {
        charged: player.hintCharges[player.paidHints?.indexOf(hint.points) ?? -1],
      }),
      hint: { gameId: open.gameId, game: game.name, level, text: text ?? fallback },
      ...(text !== undefined &&
        hint.cost > 0 && {
          payment: {
            cost: hint.cost,
            action: { kind: "game-hint" as const, gameId: open.gameId, quote: hint.quote },
          },
        }),
    };
  }
  const fallback = "Nobody here has a hint to give.";
  const reason = mine[0]!.game.noHints;
  return reason ? { ...no("no-hint", reason), fallback } : no("no-hint", fallback);
}

/** What kind of thing decides an ending. The ids a condition names may be things its player never found. */
type PublicCondition =
  | { readonly is: "all" | "any"; readonly of: readonly PublicCondition[] }
  | { readonly is: "not"; readonly of: PublicCondition }
  | { readonly is: "sensed"; readonly what: "sound" | "object" }
  | Pick<Extract<GameCondition, { is: "thing-state" }>, "is" | "state">
  | Extract<GameCondition, { is: "score" | "elapsed" }>
  | Pick<Extract<GameCondition, { is: "tried" }>, "is" | "result">
  | {
      readonly is: Exclude<
        GameCondition["is"],
        "all" | "any" | "not" | "sensed" | "thing-state" | "score" | "elapsed" | "tried"
      >;
    };

function publicCondition(condition: GameCondition): PublicCondition {
  switch (condition.is) {
    case "all":
    case "any":
      return { is: condition.is, of: condition.of.map(publicCondition) };
    case "not":
      return { is: condition.is, of: publicCondition(condition.of) };
    case "sensed":
      return { is: condition.is, what: "sound" in condition ? "sound" : "object" };
    case "thing-state":
      return { is: condition.is, state: condition.state };
    case "score":
      return { is: condition.is, atLeast: condition.atLeast };
    case "elapsed":
      return { is: condition.is, ms: condition.ms };
    case "tried":
      return { is: condition.is, result: condition.result };
    default:
      return { is: condition.is };
  }
}

// A player can collect each single award but the first ending closes the game.
function scoreCeiling(
  points: NonNullable<GameDeclaration["score"]>["points"],
  endings: GameDeclaration["endings"],
) {
  let total = 0;
  for (const point of points) {
    if (point.worth <= 0) continue;
    if (point.repeat) return undefined;
    total += point.worth;
  }
  return total + Math.max(0, ...endings.map((ending) => ending.points ?? 0));
}

/** The caller's current game, or their latest ending, without another player's ledger. */
export function currentGameScore(
  declared: readonly GameDeclaration[] = [],
  games: GamesState | undefined,
  person: GamePerson,
) {
  const mine = (player: GamePerson) => samePerson(player, person);
  const current =
    games?.open.findLast((game) => plays(game, person)) ??
    games?.ended.findLast((game) => game.players.some(mine));
  if (!current) return;
  const player = current.players.find(mine)!;
  const game = declared.find(({ id }) => id === current.game);
  const maximum =
    game?.score && (game.score.maximum ?? scoreCeiling(game.score.points, game.endings));
  return {
    id: current.gameId,
    game: current.game,
    score: player.score,
    ...(maximum !== undefined && { maximum }),
    ...("result" in player && { result: player.result }),
  };
}

const about = ({ id, name, about }: GameDeclaration) => ({ id, name, about });

/**
 * The games of a world as one visitor may read them: those they are in, whole; those they were in, as
 * they ended; the ones they are invited to; and the ones a player may start. `tableOf` finds what
 * `forgottenTables` names.
 */
export function gamesView(
  declared: readonly GameDeclaration[] = [],
  games: GamesState | undefined,
  person: GamePerson,
  nameOf: (personaId: string) => string,
  tableOf: FindTable = () => undefined,
  witnessed: ReadonlyMap<string, { id: string; name: string; text: string }> = new Map(),
  characterName?: (id: string) => string | undefined,
) {
  const is = (one: GamePerson) => samePerson(one, person);
  const playerName = (one: GamePerson) =>
    (characterName && samePerson(one, characterSeat(one.personaId))
      ? characterName(one.personaId)
      : undefined) ?? nameOf(one.personaId);
  // Two people may use one persona: `you` says which of them is asking, and no other id is shown.
  const named = <T extends GamePerson>(one: T) => {
    const { personaId: id, principalId: _principal, worldMembershipId: _member, ...rest } = one;
    if (!is(one) && "assisted" in rest) delete rest.assisted;
    return { id, name: playerName(one), you: is(one), ...rest };
  };
  const witness = (source: EndedGame["source"]) => {
    if (source && samePerson(source, person))
      return { act: source.act, actor: { id: source.personaId, name: nameOf(source.personaId) } };
    const seen =
      source &&
      (witnessed.get(source.eventId) ??
        (source.departure && witnessed.get(source.departure.eventId)));
    if (seen && source && seen.id === source.personaId)
      return { act: source.act, actor: { id: seen.id, name: seen.name }, description: seen.text };
    return undefined;
  };
  const endingActor = (source: EndedGame["source"]) => {
    const seen = witness(source);
    return seen && { actor: seen.actor };
  };
  const progress = (
    endings: GameDeclaration["endings"],
    score: NonNullable<GameDeclaration["score"]>,
    players: readonly (GamePerson & Pick<GamePlayer, "changes" | "score" | "truncated">)[],
  ) => {
    const mine = players.find(is)!;
    const changes = (mine.changes ?? []).map(({ source, ...change }) =>
      change.commandId ? change : { ...change, ...witness(source) },
    );
    const others = score.shared ? players.filter((p) => !is(p)) : [];
    const known = others.flatMap((p) =>
      (p.changes ?? []).flatMap(({ source, worth, at }) => {
        const seen = witness(source);
        if (!seen || !source) return [];
        return [{ sequence: BigInt(source.sequence), player: p.personaId, worth, at, ...seen }];
      }),
    );
    // Each player keeps their own ledger. Interleave visible entries in journal order.
    const sharedChanges = known
      .sort((a, b) => (a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0))
      .map(({ sequence: _sequence, ...change }) => change);
    const otherScore = others.reduce((sum, p) => sum + p.score, 0);
    const unseenWorth =
      mine.score + otherScore - [...changes, ...sharedChanges].reduce((sum, c) => sum + c.worth, 0);
    const sharedHistory = others.some((p) => p.changes?.length);
    const truncated = mine.truncated || others.some((p) => p.truncated);
    const maximum = score.maximum ?? scoreCeiling(score.points, endings);
    const rank = score.ranks?.find((row) => row.score <= mine.score)?.title;
    return {
      name: score.name,
      yours: mine.score,
      changes,
      ...(sharedHistory && { sharedChanges }),
      ...((sharedHistory || truncated || unseenWorth !== 0) && { unseenWorth }),
      ...(truncated && { truncated: true }),
      ...(score.shared && { shared: players.reduce((sum, p) => sum + p.score, 0) }),
      ...(maximum !== undefined && { maximum }),
      ...(rank && { rank }),
    };
  };
  const tabled = ({ games: played, scores, complete, fromGameId }: GameTable) => ({
    ...(fromGameId && { fromGameId }),
    games: played,
    scores: scores.map((one) => ({
      ...named(one),
      ...(one.parts &&
        one.parts.length < played && {
          truncated: true,
          unseenWorth: one.score - one.parts.reduce((sum, part) => sum + part.worth, 0),
        }),
    })),
    complete,
  });
  // An account entry has room for so much: what a round came to is told whole here, after the end too.
  const rounds = (game: Pick<OpenGame, "told" | "chosen">) => {
    const last = lastRound(game, person);
    return {
      ...(last && { lastRound: last }),
      ...(game.chosen?.length && {
        chosen: game.chosen.map(({ phase, round, results }) => ({
          phase,
          round,
          results: results.map(({ by, ...result }) => ({
            ...result,
            ...(by && { by: { id: by.personaId, name: playerName(by), you: is(by) } }),
          })),
        })),
      }),
    };
  };
  const known = (id: string) => declared.find((game) => game.id === id);
  const opened = (games?.open ?? []).flatMap((open) => {
    const game = known(open.game);
    return game ? [{ open, game }] : [];
  });
  const stop = <By extends object>({ name, result, others }: GameOutcome, how: string, by: By) => ({
    ...by,
    name,
    how,
    result,
    others,
  });
  return {
    playing: opened
      .filter(({ open }) => plays(open, person))
      .map(({ open, game }) => {
        const table = runningTable(games, gameTableKey(game.id, open.players), tableOf);
        const sideId = open.sides && stillPlaying(open).find(is)?.sideId;
        return {
          id: open.gameId,
          game: about(game),
          ...(open.assignments && { start: ownStart(open, person) }),
          status: open.since === undefined ? "gathering" : "playing",
          players: open.players.map(
            ({
              hintDue: _hintDue,
              paidHints: _paidHints,
              hintCharges: _hintCharges,
              awarded: _awarded,
              truncated: _truncated,
              changes: _changes,
              activeAt: _activeAt,
              ...player
            }) => named(player),
          ),
          invited: open.invited
            .filter((seat) => !open.sides || (sideId !== undefined && seat.sideId === sideId))
            .map(named),
          ...(open.sides && {
            sides: open.sides.map(({ id, name, capacity, departure, holds }) => ({
              id,
              name,
              capacity,
              ...(sideId === id && { holds }),
              ...(departure && {
                departure: { player: nameOf(departure.personaId), effect: departure.effect },
              }),
            })),
          }),
          turn: turnView(game, open, person, playerName),
          ...rounds(open),
          ...(game.question && {
            question: game.question.map(({ ask, answer }) => ({ ask, answer })),
            ...(open.accountHeld !== undefined && { accountHeld: open.accountHeld }),
          }),
          // The tested act names its target and the results tell what a claim would cause.
          ...(game.tests && { tests: game.tests.map(({ id, does }) => ({ id, does })) }),
          ...(game.score && {
            score: {
              ...progress(game.endings, game.score, open.players),
              ...(game.score.carry && { until: game.score.carry }),
              ...(table && { table: tabled(table) }),
            },
          }),
          endsWhen: [
            ...game.endings.map((ending) =>
              stop(ending, ending.how, {
                by: "goal",
                when: publicCondition(ending.when),
                who: ending.who,
              }),
            ),
            ...(open.sides
              ? []
              : [
                  stop(
                    game.givingUp,
                    `Fewer than ${game.players.min} of its players are left, the others having given up.`,
                    { by: "giving-up", fewerThan: game.players.min },
                  ),
                ]),
            stop(game.agreeing, "Everyone still playing agrees to stop.", {
              by: "agreeing",
              who: "all",
            }),
          ],
        };
      }),
    ended: (games?.ended ?? [])
      .filter(({ players }) => players.some(is))
      .map(({ gameId, game, ending, name, says, players, table, at, source, ...kept }) => ({
        id: gameId,
        game: { id: game, name: known(game)?.name ?? game },
        ending,
        ...endingActor(source),
        name,
        says,
        at: at.toString(),
        players: players.map(({ truncated: _truncated, changes: _changes, ...player }) =>
          named(player),
        ),
        ...(known(game)?.score && {
          score: {
            ...progress(known(game)!.endings, known(game)!.score!, players),
            ...(table && { table: tabled(table) }),
          },
        }),
        ...rounds(kept),
        ...(table && { table: tabled(table) }),
      })),
    invitations: opened
      .filter(({ open }) => open.invited.some(is))
      .map(({ open, game }) => ({
        id: open.gameId,
        game: about(game),
        ...choices(game, open),
        ...(open.sides && { sideId: open.invited.find(is)?.sideId }),
        players: open.players.map((one) => ({ id: one.personaId, name: playerName(one) })),
      })),
    mayStart: declared
      .filter(({ start }) => start.on === "players")
      .map((game) => ({
        ...about(game),
        ...choices(game),
        players: { min: game.players.min, max: game.players.max },
      })),
    over: games?.over ?? null,
  };
}

const lengths = {
  ...Object.fromEntries(gameActs.map(({ kind }) => [kind, 0])),
  "game-start": 0,
  "game-invite": 0,
  "game-join": 0,
  "game-give-up": 0,
  "game-agree": 0,
};

export const gamesFamily: VisitorFamily<"games"> = {
  id: "games",
  lengths,
  timeless: Object.keys(lengths),
};
