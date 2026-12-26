import {
  eventRefersTo,
  findEntity,
  type GameDeclaration,
  type GamePlayer,
  gamePhase,
  type OpenGame,
  personOf,
  samePerson,
  turnRefusal,
} from "@clockgrove/domain";
import { type GameMove, gameActRefusal, piecesAsked, visitorActLength } from "@clockgrove/kernel";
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
      holds: (persona, id) => {
        const holder = thing(id)?.heldBy;
        return holder?.kind === "persona" && holder.personaId === persona;
      },
    },
    piecesAsked(policy.holdings, state.privateHoldings),
    kind,
    pile,
    move,
  );
}

const observation = new Set(["visitor.examined", "visitor.sound"]);

/** Inspect typed operands before the act and resolved targets afterwards (handles, trades and requests). */
export function playingGame(
  act: VisitorAct,
  timed: { type: string; payload: unknown },
  run: () => WorldCommandAppend,
  wallTime?: () => bigint,
  /** The game whose sealed round the act settles: every other game still judges it. */
  settling?: string,
): WorldCommandAppend {
  const games = act.state.games?.open;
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

  const check = (result?: WorldCommandAppend) => {
    for (const open of games) {
      if (open.gameId === settling) continue;
      const game = act.policy.games?.find((one) => one.id === open.game);
      if (!game?.turns || moves.some((one) => one.gameId === open.gameId)) continue;
      const { pieces, acts } = game.turns;
      // Whatever a player does about the game itself is no move of a sealed round.
      if (
        kind !== "game-pass" &&
        kind.startsWith("game-") &&
        gamePhase(game, open)?.rule === "sealed"
      )
        continue;
      const pass = kind === "game-pass" && action.gameId === open.gameId;
      const named = acts.find(
        (one) =>
          one === kind ||
          one === outer.use ||
          (kind === "pickup" && one === "take") ||
          (kind === "play-piece" && one === "play"),
      );
      const addressed = action.gameId === open.gameId || claim === open.gameId;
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

      // Table moves check their rules with the validated selection and destination.
      if (named && named !== "lay" && named !== "draw-card") {
        const failure = checkActRules(act, game, open, player, named);
        if (failure) return failure;
      }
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
