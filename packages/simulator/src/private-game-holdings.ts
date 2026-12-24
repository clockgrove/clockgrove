import type { NamedRandomState } from "@clockgrove/domain";
import {
  advanceNamedRandomStream,
  drawNamedRandomStream,
  restoreNamedRandomState,
} from "@clockgrove/kernel";
import type { PrivateGameHoldings } from "@clockgrove/world-pack-sdk";

/** Who holds which pieces, by guest id and in the order dealt, and the pieces still undealt. */
export interface Holdings {
  readonly hands: ReadonlyMap<string, readonly string[]>;
  readonly pile: readonly string[];
}

const SPAN = 2 ** 32;

/** A uniform index below `bound`, drawing again past the largest whole multiple of it. */
function index(state: NamedRandomState, stream: string, bound: number) {
  const limit = Math.floor(SPAN / bound) * bound;
  for (let next = state; ; ) {
    const { randomState, draw } = drawNamedRandomStream(next, stream);
    const value = Number(BigInt.asUintN(32, draw.rawValue));
    if (value < limit) return { state: randomState, value: value % bound };
    next = randomState;
  }
}

/** The pieces in the order a Fisher–Yates shuffle from `state` leaves them, and the state after. */
function shuffle(state: NamedRandomState, rules: PrivateGameHoldings) {
  const order = rules.pieces.map(({ id }) => id);
  let now = state;
  for (let top = order.length - 1; top > 0; top--) {
    const drawn = index(now, rules.stream, top + 1);
    now = drawn.state;
    [order[top], order[drawn.value]] = [order[drawn.value]!, order[top]!];
  }
  return { order, state: now };
}

/** Where a game's shuffle began: the stream's draw index and its four state words, in decimal. */
export interface DealStart {
  readonly draw: number;
  readonly state: readonly string[];
}

/**
 * How far past the recorded state a deal may start. Checking a deal walks the stream from the
 * recorded state to it, so a journal can never make that walk unbounded.
 */
export const DEAL_DRAWS = 2 ** 24;

/**
 * Deals a world's games from its recorded random state. `next` shuffles a new game from where the
 * world's dealing stands and says where that was; `at` shuffles again from where a journal says,
 * once the stream is shown to stand there; `dealt` says where the next new game would start, for
 * the host to keep and give back as `dealt`, so a world it opens again never deals a game twice.
 */
export function holdingDealer(
  rules: PrivateGameHoldings,
  recorded: string | undefined,
  dealt?: unknown,
) {
  if (recorded === undefined)
    throw new Error("A game with holdings deals from the world's recorded random state");
  const genesis = restoreNamedRandomState(recorded);
  const stream = genesis[rules.stream];
  if (!stream) throw new Error(`The recorded random state has no stream ${rules.stream}`);
  const first = Number(stream.draws);
  const startOf = (state: NamedRandomState): DealStart => ({
    draw: Number(state[rules.stream]!.draws),
    state: state[rules.stream]!.state.map((word) => word.toString()),
  });
  /** The stream where `deal` says it stood, walked there from the recorded state; else undefined. */
  const reached = (deal: unknown) => {
    if (typeof deal !== "object" || deal === null) return undefined;
    const { draw, state: words } = deal as Partial<DealStart>;
    if (!Number.isSafeInteger(draw)) return undefined;
    const ahead = (draw as number) - first;
    if (ahead < 0 || ahead > DEAL_DRAWS) return undefined;
    if (!Array.isArray(words) || words.length !== stream.state.length) return undefined;
    const at = advanceNamedRandomStream(genesis, rules.stream, ahead);
    const start = startOf(at);
    return start.state.every((word, n) => word === words[n]) ? { at, start } : undefined;
  };
  let state = genesis;
  if (dealt !== undefined) {
    const kept = reached(dealt);
    if (!kept) throw new Error("The kept dealing position is not on the world's recorded stream");
    state = kept.at;
  }
  /** Deals after `after` start no earlier than where it leaves the stream. */
  const passed = (after: NamedRandomState) => {
    if (after[rules.stream]!.draws > state[rules.stream]!.draws) state = after;
  };
  return {
    next() {
      const deal = startOf(state);
      if (deal.draw - first > DEAL_DRAWS) throw new Error("This world has dealt all its games");
      const shuffled = shuffle(state, rules);
      state = shuffled.state;
      return { deal, pile: shuffled.order };
    },
    at(deal: unknown) {
      const found = reached(deal);
      if (!found) throw new Error("Inconsistent game journal");
      const shuffled = shuffle(found.at, rules);
      passed(shuffled.state);
      return { deal: found.start, pile: shuffled.order };
    },
    dealt: () => startOf(state),
  };
}

/** `holdings` after `guestId` is dealt up to `deal` pieces from the top of the pile. */
export function dealTo(holdings: Holdings, guestId: string, deal: number): Holdings {
  return {
    hands: new Map(holdings.hands).set(guestId, holdings.pile.slice(0, deal)),
    pile: holdings.pile.slice(deal),
  };
}

/** `holdings` after `guestId` leaves: their pieces go under the pile, unseen. */
export function returnHand(holdings: Holdings, guestId: string): Holdings {
  const hands = new Map(holdings.hands);
  const hand = hands.get(guestId) ?? [];
  hands.delete(guestId);
  return { hands, pile: [...holdings.pile, ...hand] };
}

/** `holdings` after `from` gives up `pieceId`, to `to` when passed, out of the game when played. */
export function movePiece(
  holdings: Holdings,
  from: string,
  pieceId: string,
  to?: string,
): Holdings {
  const hands = new Map(holdings.hands);
  hands.set(
    from,
    (hands.get(from) ?? []).filter((id) => id !== pieceId),
  );
  if (to !== undefined) hands.set(to, [...(hands.get(to) ?? []), pieceId]);
  return { hands, pile: holdings.pile };
}

/** A piece as a sentence reads it. */
export function pieceReading(rules: PrivateGameHoldings, pieceId: string) {
  return `the ${rules.pieces.find(({ id }) => id === pieceId)!.name}`;
}
