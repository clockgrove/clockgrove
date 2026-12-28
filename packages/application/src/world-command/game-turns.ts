import {
  eventRefersTo,
  findEntity,
  type GameDeclaration,
  type GamePerson,
  type GamePlayer,
  gamePhase,
  type OpenGame,
  personOf,
  samePerson,
  turnRefusal,
} from "@clockgrove/domain";
import {
  characterSeat,
  type GameMove,
  gameActRefusal,
  piecesAsked,
  visitorActLength,
} from "@clockgrove/kernel";
import { refused, type VisitorAct } from "../visitor/act.js";
import { isRecord } from "../visitor/reading.js";
import { visitorActKind } from "./play-time.js";
import { roundGate } from "./round-orders.js";
import type { WorldCommandAppend } from "./types.js";

export function checkActRules(
  act: VisitorAct,
  game: GameDeclaration,
  open: OpenGame,
  player: GamePlayer,
  kind: string,
  pile?: string,
  move?: readonly string[],
) {
  if (!game.actRules) return undefined;
  const { state, policy } = act;
  const thing = (id: string) => findEntity(state.entities, id);
  return gameActRefusal(
    game,
    open,
    player,
    {
      time: state.simulationTime,
      visitors: act.locked.visitorListeners ?? [],
      thing,
      ...(state.privateHoldings && { holdings: state.privateHoldings }),
      holds: (persona, id, who) => {
        const holder = thing(id)?.heldBy;
        if (samePerson(who, characterSeat(who.personaId)))
          return holder?.kind === "character" && holder.objectId === who.personaId;
        return holder?.kind === "persona" && holder.personaId === persona;
      },
    },
    piecesAsked(policy.holdings, state.privateHoldings),
    kind,
    pile,
    move,
  );
}

/** The sealed round an act settles, as its player's order. */
export interface SettlingRound {
  /** Its game's named rules still judge the act, and its turns do not: every other game's do. */
  readonly gameId: string;
  /** What its phase calls the order, whatever else the game's acts could call it. */
  readonly kind: string;
  /** The open games, their turns as the orders settled before this one left them. */
  readonly open: readonly OpenGame[];
}

const observation = new Set(["visitor.examined", "visitor.sound"]);

/** Whoever left a side after its round closed has no place in the game: their orders settle still. */
const left = (who: GamePerson): GamePlayer => ({
  ...personOf(who),
  status: "gave-up",
  agrees: false,
  score: 0,
  awarded: [],
});

/** Inspect typed operands before the act and resolved targets afterwards (handles, trades and requests). */
export function playingGame(
  act: VisitorAct,
  timed: { type: string; payload: unknown },
  run: () => WorldCommandAppend,
  wallTime?: () => bigint,
  settling?: SettlingRound,
): WorldCommandAppend {
  const games = settling?.open ?? act.state.games?.open;
  if (!games?.length || !act.policy.games?.some((game) => game.turns)) return run();
  const { type, payload } = timed;
  const outer = isRecord(payload) ? payload : {};
  const action = isRecord(outer.action) ? outer.action : outer;
  const kind = visitorActKind(type, payload);
  const claim =
    act.request.command.type === "visitor.try" && isRecord(act.request.command.payload)
      ? act.request.command.payload.gameId
      : undefined;
  const moves: GameMove[] = [];
  const gated = roundGate(act, action, wallTime);
  if (gated) return { ...refused(gated), visitorDenial: "policy-denied" };

  const judged = new Set<string>();
  // Table moves check their rules with the validated selection and destination.
  const byRule = (game: GameDeclaration, open: OpenGame, player: GamePlayer, named: string) =>
    named === "lay" || named === "draw-card"
      ? undefined
      : checkActRules(act, game, open, player, named);

  const check = (result?: WorldCommandAppend) => {
    for (const open of games) {
      const game = act.policy.games?.find((one) => one.id === open.game);
      if (!game?.turns || judged.has(open.gameId)) continue;
      const { pieces, acts } = game.turns;
      const pass = kind === "game-pass" && action.gameId === open.gameId;
      const named = acts.find(
        (one) =>
          one === kind ||
          one === outer.use ||
          (kind === "pickup" && one === "take") ||
          (kind === "play-piece" && one === "play"),
      );
      const settles = open.gameId === settling?.gameId;
      const addressed =
        settles ||
        action.gameId === open.gameId ||
        claim === open.gameId ||
        result?.tried?.fact.gameId === open.gameId;
      // An order of the round, or whatever a player does about the game itself while one is open, is
      // no move of a turn. The game's rules for the act hold all the same.
      if (
        settles ||
        (kind !== "game-pass" &&
          kind.startsWith("game-") &&
          gamePhase(game, open)?.rule === "sealed")
      ) {
        const who =
          open.players.find((one) => samePerson(one, act)) ?? (settles ? left(act) : undefined);
        const called = settles ? settling.kind : named;
        const failure = addressed && called && who && byRule(game, open, who, called);
        if (failure) return failure;
        judged.add(open.gameId);
        continue;
      }
      const touches = pieces.some(
        (piece) =>
          [
            action.pieceId,
            action.objectId,
            action.toolId,
            action.targetId,
            action.containerId,
            action.materialId,
            type === "visitor.sense" && (kind === "light" || kind === "extinguish")
              ? action.target
              : undefined,
          ].includes(piece) ||
          result?.events.some(
            (event) =>
              event.type.startsWith("visitor.") &&
              !observation.has(event.type) &&
              (event.type !== "visitor.sense" ||
                (isRecord(event.payload) && event.payload.kind === "light-changed")) &&
              eventRefersTo(event.type, event.payload, piece),
          ),
      );
      if (!pass && !(addressed && named) && !touches) continue;
      const player = open.players.find((one) => one.status === "playing" && samePerson(one, act));
      if (!player)
        return { code: "not-playing", reason: "Only players may act on this game's pieces." };
      if (!pass && !named)
        return { code: "not-allowed", reason: "That is not a declared act for this piece." };
      if (
        act.locked.clockPolicy?.running !== false &&
        open.turn?.deadline !== undefined &&
        wallTime &&
        wallTime() >= BigInt(open.turn.deadline)
      )
        return {
          code: "out-of-turn",
          reason: open.turn.holder
            ? `The deadline for ${open.turn.holder.personaId}'s turn has passed.`
            : "The deadline for this round has passed.",
        };
      const duration = visitorActLength(act.policy, kind);
      const denial = turnRefusal(game, open, act, duration);
      if (denial) return denial;

      const failure = named && byRule(game, open, player, named);
      if (failure) return failure;
      judged.add(open.gameId);
      moves.push({
        ...personOf(act),
        gameId: open.gameId,
        kind: pass ? "game-pass" : named!,
        duration,
        together: gamePhase(game, open)?.rule === "together",
      });
    }
    return undefined;
  };
  const before = check();
  if (before) return { ...refused(before), visitorDenial: "policy-denied" };
  const result = run();
  if (result.outcome !== "committed") return result;
  const after = check(result);
  if (after) return { ...refused(after), visitorDenial: "policy-denied" };
  return moves.length ? { ...result, gameMoves: moves } : result;
}
