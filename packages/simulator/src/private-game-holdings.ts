import type { NamedRandomState } from "@clockgrove/domain";
import { drawNamedRandomStream, restoreNamedRandomState } from "@clockgrove/kernel";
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

const WORD = /^-?(0|[1-9][0-9]{0,9})$/u;

/**
 * Deals a world's games from its recorded random state. `next` shuffles a new game from where the
 * last one left the stream and says where that was; `at` shuffles again from where a journal says.
 */
export function holdingDealer(rules: PrivateGameHoldings, recorded: string | undefined) {
  if (recorded === undefined)
    throw new Error("A game with holdings deals from the world's recorded random state");
  const genesis = restoreNamedRandomState(recorded);
  const stream = genesis[rules.stream];
  if (!stream) throw new Error(`The recorded random state has no stream ${rules.stream}`);
  const first = Number(stream.draws);
  let state = genesis;
  return {
    next() {
      const now = state[rules.stream]!;
      const deal: DealStart = {
        draw: Number(now.draws),
        state: now.state.map((word) => word.toString()),
      };
      const shuffled = shuffle(state, rules);
      state = shuffled.state;
      return { deal, pile: shuffled.order };
    },
    at(deal: unknown) {
      const inconsistent = () => new Error("Inconsistent game journal");
      if (typeof deal !== "object" || deal === null) throw inconsistent();
      const { draw, state: words } = deal as Partial<DealStart>;
      if (!Number.isSafeInteger(draw) || (draw as number) < first) throw inconsistent();
      if (!Array.isArray(words) || words.length !== stream.state.length) throw inconsistent();
      if (!words.every((word) => typeof word === "string" && WORD.test(word))) throw inconsistent();
      const at = {
        ...genesis,
        [rules.stream]: { ...stream, state: words.map(BigInt), draws: BigInt(draw as number) },
      };
      // The kernel refuses a state no stream could reach, such as all zero or out of range.
      try {
        return shuffle(at, rules).order;
      } catch {
        throw inconsistent();
      }
    },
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
