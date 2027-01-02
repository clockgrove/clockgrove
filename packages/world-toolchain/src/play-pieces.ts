import { holdingView } from "../../kernel/src/index.js";
import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";
import { type Position, person } from "./play-world.js";

export type PieceAction =
  | { kind: "pass" | "show"; pieceId: string; personId: string }
  | { kind: "play"; pieceId: string }
  | { kind: "lay"; holdingId: string; pileId: string; pieceIds: string[] }
  | { kind: "draw-card"; holdingId: string; pileId: string };

// Order matters when the top piece can be drawn back. Generate lazily under
// the same budget as other variable operands.
function* lays(hand: string[], prefix: string[] = []): Generator<string[]> {
  for (const piece of hand) {
    const move = [...prefix, piece];
    yield move;
    yield* lays(
      hand.filter((id) => id !== piece),
      move,
    );
  }
}

export function* pieces(
  position: Position,
  policy: VisitorPolicy,
  player: number,
  gameId: string | undefined,
  space: string,
  expose: boolean,
  limit: number,
  incomplete: (why: string) => void,
): Generator<PieceAction> {
  const state = position.document.state;
  const who = person(player, position);
  const hand = holdingView(policy.holdings, state.privateHoldings, who, []);
  if (!hand) return;
  for (const { id: pieceId } of hand.pieces) {
    for (const other of state.visitors ?? []) {
      if (
        other.spaceId !== space ||
        other.coverId ||
        other.needs?.diedBy ||
        other.personaId === who.personaId
      )
        continue;
      yield { kind: "pass", pieceId, personId: other.personaId };
      if (expose) yield { kind: "show", pieceId, personId: other.personaId };
    }
    if (expose) yield { kind: "play", pieceId };
  }
  for (const table of hand.tables ?? []) {
    if (table.gameId !== gameId) continue;
    const { holdingId } = table;
    const declared = policy.holdings?.find((h) => h.id === holdingId);
    const ids = hand.pieces
      .filter((p) => declared?.pieces.some((item) => item.id === p.id))
      .map((p) => p.id);
    for (const { id: pileId, count } of table.piles) {
      if (count) yield { kind: "draw-card", holdingId, pileId };
      if (pileId === "draw") continue;
      let tried = 0;
      for (const pieceIds of lays(ids)) {
        if (++tried > limit) {
          incomplete("piece limit: lay");
          break;
        }
        yield { kind: "lay", holdingId, pileId, pieceIds };
      }
    }
  }
}
