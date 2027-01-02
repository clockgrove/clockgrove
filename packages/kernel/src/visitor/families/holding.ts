import {
  applyHoldingFact,
  deckOf,
  FIXED_ACT_LENGTHS,
  type GameDeclaration,
  type GamePerson,
  type GamesState,
  type HeldDeck,
  type HoldingDeclaration,
  type HoldingFact,
  type HoldingPiece,
  handCrossing,
  handIn,
  MAX_HELD_DECKS,
  MAX_HOLDING_PIECES,
  type OpenGame,
  type PrivateHoldings,
  personOf,
  samePerson,
} from "@clockgrove/domain";
import type { VisitorFamily } from "../family.js";
import { characterSeat } from "../game-turns.js";

declare module "../family.js" {
  interface VisitorFamilies {
    holding: true;
  }
}

/** What a visitor does with a piece they hold unseen. `personId` is another visitor's persona. */
export type HoldingAction =
  | { readonly kind: "show" | "pass"; readonly pieceId: string; readonly personId: string }
  | { readonly kind: "play"; readonly pieceId: string };

export type TableAction = {
  readonly gameId: string;
  readonly holdingId: string;
  readonly pileId: string;
} & (
  | { readonly kind: "lay"; readonly pieceIds: readonly string[] }
  | { readonly kind: "draw-card" }
);

type Declared = readonly HoldingDeclaration[] | undefined;
type Moved = Extract<HoldingFact, { readonly action: "shown" | "passed" | "played" }>;

/** The decks `declared` may be dealt as: one for the world, or one for each game of theirs open. */
function groups(
  declaration: HoldingDeclaration,
  visitors: readonly GamePerson[],
  games: GamesState | undefined,
): readonly { readonly gameId?: string; readonly people: readonly GamePerson[] }[] {
  if (declaration.game === undefined) return [{ people: visitors }];
  return (games?.open ?? [])
    .filter(({ game }) => game === declaration.game)
    .map(({ gameId, players }) => ({
      gameId,
      people: players.filter(
        (player) =>
          player.status === "playing" &&
          (samePerson(player, characterSeat(player.personaId)) ||
            visitors.some((one) => samePerson(one, player))),
      ),
    }));
}

/**
 * What follows for the pieces a world deals from an act that left it with these visitors and games:
 * the hands of whoever is gone go back under their pile, a deck nobody holds a hand of is put away,
 * and whoever has none is dealt one. `shuffle` puts a new deck's pieces in order. Asked again of what
 * it left, it answers no facts.
 */
export function settleHoldings(
  declared: readonly HoldingDeclaration[],
  before: PrivateHoldings | undefined,
  {
    visitors,
    games,
    arrivedHands,
  }: {
    readonly visitors: readonly GamePerson[];
    readonly games: GamesState | undefined;
    readonly arrivedHands?: ReadonlySet<string> | undefined;
  },
  shuffle: (stream: string, pieces: readonly string[]) => readonly string[],
): { readonly held: PrivateHoldings | undefined; readonly facts: readonly HoldingFact[] } {
  const facts: HoldingFact[] = [];
  let held = before;
  const record = (fact: HoldingFact) => {
    held = applyHoldingFact(held, fact);
    facts.push(fact);
  };
  const wanted = declared.flatMap((declaration) =>
    groups(declaration, visitors, games).map(({ gameId, people }) => ({
      declaration,
      of: { holding: declaration.id, ...(gameId !== undefined && { gameId }) },
      people,
    })),
  );
  for (const { holding, gameId, hands } of before ?? []) {
    const of = { holding, ...(gameId !== undefined && { gameId }) };
    const group = wanted.find((one) => one.of.holding === holding && one.of.gameId === gameId);
    const people = group?.people ?? [];
    const gone = hands.filter((hand) =>
      hand.away
        ? !group && hand.away.crossing === "keep" && arrivedHands?.has(hand.away.departure)
        : !(hand.travelling && visitors.some((one) => samePerson(one, hand))) &&
          !people.some((one) => samePerson(one, hand)),
    );
    if (gone.length === hands.length) record({ action: "cleared", ...of });
    else
      for (const hand of gone)
        record({ action: hand.away ? "released" : "returned", ...of, by: personOf(hand) });
  }
  for (const { declaration, of, people } of wanted)
    for (const one of people) {
      const deck = deckOf(held, of.holding, of.gameId);
      if (deck?.hands.some((hand) => samePerson(hand, one))) continue;
      // Foreign game decks and unanswered departures can occupy local deck slots.
      if (!deck && (held?.length ?? 0) >= MAX_HELD_DECKS) break;
      const { stream, pieces, deal } = declaration;
      const pile =
        deck?.pile ??
        shuffle(
          stream,
          pieces.map(({ id }) => id),
        );
      record({
        action: "dealt",
        ...of,
        by: personOf(one),
        pieces: pile.slice(0, deal),
        pile: pile.slice(deal),
      });
    }
  return { held, facts };
}

/** The pieces a game's conditions ask of a player, once every hand they are to have is dealt. */
export const piecesAsked =
  (declared: Declared, held: PrivateHoldings | undefined) =>
  (player: GamePerson, { game, gameId }: OpenGame): ReadonlySet<string> | undefined => {
    const hands = (declared ?? []).flatMap((one) =>
      one.game === undefined || one.game === game
        ? [handIn(deckOf(held, one.id, one.game && gameId), player)]
        : [],
    );
    return hands.includes(undefined)
      ? undefined
      : new Set(hands.flatMap((hand) => hand?.pieces ?? []));
  };

const no = (code: string, reason: string) => ({ ok: false, code, reason }) as const;

/** A game hand is the authority for exactly one deck, including when empty. */
export function decideTable(
  held: PrivateHoldings | undefined,
  declared: Declared,
  games: GamesState | undefined,
  declarations: readonly GameDeclaration[] | undefined,
  who: GamePerson,
  spaceId: string,
  action: TableAction,
) {
  const { holdingId: holding, gameId, pileId: pile } = action;
  const open = games?.open.find((one) => one.gameId === gameId);
  const game = declarations?.find((one) => one.id === open?.game);
  const player = open?.players.find((one) => one.status === "playing" && samePerson(one, who));
  const deck = deckOf(held, holding, gameId);
  const hand = handIn(deck, who);
  const piles = declared?.find((one) => one.id === holding && one.game === open?.game)?.piles;
  if (!open || !game || !player || !deck || !hand || !piles)
    return no("not-playing", "Only players may use this deck.");
  if (game.turns && !game.turns.acts.includes(action.kind))
    return no("not-allowed", "That act is not allowed in this game.");
  const target = piles.find((one) => one.id === pile);
  const base = { holding, gameId, pile, by: personOf(who), spaceId };
  if (action.kind === "draw-card") {
    if (!target && pile !== "draw") return no("no-pile", "No such pile.");
    const piece =
      pile === "draw" ? deck.pile[0] : deck.table?.find((card) => card.pile === pile)?.piece;
    if (!piece) return no("empty-pile", "That pile is empty.");
    return { ok: true, game, open, player, fact: { ...base, action: "drew", piece } } as const;
  }
  if (!target) return no("no-pile", "No such table pile.");
  const pieces = action.pieceIds;
  if (
    !pieces.length ||
    pieces.length > MAX_HOLDING_PIECES ||
    new Set(pieces).size !== pieces.length ||
    pieces.some((id) => !hand.pieces.includes(id))
  )
    return no("not-held", "You do not hold those pieces.");
  return {
    ok: true,
    game,
    open,
    player,
    fact: { ...base, action: "laid", pieces, face: target.face },
  } as const;
}

/** Whether a visitor may do `action` with a piece, and what is recorded of it. */
export function decideHolding(
  held: PrivateHoldings | undefined,
  who: GamePerson & {
    readonly spaceId: string;
    readonly visitors: readonly (GamePerson & { readonly spaceId: string })[];
  },
  action: HoldingAction,
  declared?: Declared,
): ReturnType<typeof no> | { readonly ok: true; readonly fact: Moved } {
  const { spaceId } = who;
  const by = personOf(who);
  const { pieceId: piece } = action;
  const deck = held?.find((one) => handIn(one, by)?.pieces.includes(piece));
  // The same words whether or not there is such a piece, or someone else holds it.
  if (!deck) return no("not-held", "You hold no such piece.");
  const { holding, gameId } = deck;
  const fact = { holding, ...(gameId !== undefined && { gameId }), by, piece, spaceId };
  if (action.kind === "play" && declared?.some((one) => one.id === holding && one.piles))
    return no("table-play", "Lay these pieces on a pile.");
  if (action.kind === "play") return { ok: true, fact: { action: "played", ...fact } };
  // As a whisper's listener, they are whoever alone here goes by the persona.
  const [other, ...more] = who.visitors.filter(
    (one) => one.personaId === action.personId && one.spaceId === spaceId,
  );
  if (!other || more.length || samePerson(other, by)) return no("absent", "They are not here.");
  const to = personOf(other);
  if (action.kind === "show") return { ok: true, fact: { action: "shown", ...fact, to } };
  return handIn(deck, to)
    ? { ok: true, fact: { action: "passed", ...fact, to } }
    : no("not-playing", "They are not playing with this piece.");
}

/** A piece of a recorded holding, by its name, or by its id once the pack has dropped it. */
export const holdingPiece = (
  declared: Declared,
  { holding }: Pick<HeldDeck, "holding">,
  id: string,
): HoldingPiece =>
  declared?.find((one) => one.id === holding)?.pieces.find((piece) => piece.id === id) ?? {
    id,
    name: id,
  };

/**
 * What one visitor may read of the pieces a world deals: their own, each marked as for them alone,
 * and of the others beside them only how many, where the pack lets that be told.
 */
export function holdingView(
  declared: Declared,
  held: PrivateHoldings | undefined,
  person: GamePerson,
  beside: readonly (GamePerson & { readonly name: string })[],
  places = false,
) {
  const own = (held ?? []).flatMap((deck) => {
    const hand = handIn(deck, person);
    return hand ? [{ deck, hand }] : [];
  });
  const counted = (held ?? []).filter(
    ({ holding }) => declared?.find(({ id }) => id === holding)?.outside === "count",
  );
  const others = beside.flatMap((one) => {
    const hands = counted.flatMap((deck) => handIn(deck, one) ?? []);
    const count = hands.reduce((sum, { pieces }) => sum + pieces.length, 0);
    return hands.length ? [{ id: one.personaId, name: one.name, count }] : [];
  });
  const tables = own.flatMap(({ deck }) => {
    const piles = declared?.find((one) => one.id === deck.holding)?.piles;
    if (!piles || !deck.gameId) return [];
    return [
      {
        gameId: deck.gameId,
        holdingId: deck.holding,
        piles: [
          { id: "draw", face: "down", count: deck.pile.length },
          ...piles.map(({ id, face }) => {
            const cards = deck.table?.filter((card) => card.pile === id) ?? [];
            return {
              id,
              face,
              count: cards.length,
              ...(face === "up" && {
                pieces: cards
                  .filter((card) => card.face === "up")
                  .map((card) => holdingPiece(declared, deck, card.piece)),
              }),
            };
          }),
        ],
      },
    ];
  });
  if (!own.length && !others.length) return undefined;
  return {
    ...(places &&
      own.length > 0 && {
        crossing: own.map(({ deck }) => ({
          holdingId: deck.holding,
          ...(deck.gameId && { gameId: deck.gameId }),
          ...handCrossing(declared, deck.holding),
          private: true as const,
        })),
      }),
    pieces: own.flatMap(({ deck, hand }) =>
      hand.pieces.map((id) => ({
        ...holdingPiece(declared, deck, id),
        private: true as const,
      })),
    ),
    ...(tables.length && { tables }),
    ...(others.length > 0 && { others }),
  };
}

/** Every hand and pile, for the world's owner, whose read the journal records. */
export const holdingsRead = (declared: Declared, held: PrivateHoldings | undefined) =>
  (held ?? []).map((deck) => {
    const named = (ids: readonly string[]) =>
      ids.map((id) => {
        const { name } = holdingPiece(declared, deck, id);
        return { id, name };
      });
    return {
      holding: deck.holding,
      ...(deck.gameId !== undefined && { gameId: deck.gameId }),
      hands: deck.hands
        .filter((hand) => !hand.away || hand.away.crossing === "keep")
        .map((hand) => ({ ...personOf(hand), pieces: named(hand.pieces) })),
      pile: named(deck.pile),
      ...(deck.table && { table: deck.table }),
    };
  });

export type HoldingsRead = ReturnType<typeof holdingsRead>;

export const holdingFamily: VisitorFamily<"holding"> = {
  id: "holding",
  // `play` is the kind of playing a thing's media, which takes time, so playing a piece has its own.
  // `show` is already the kind of showing a character something, and takes none either.
  timeless: Object.keys(FIXED_ACT_LENGTHS.holding),
  lengths: { lay: 0, "draw-card": 0, pass: 0, "play-piece": 0 },
};
