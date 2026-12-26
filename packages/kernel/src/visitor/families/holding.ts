import {
  applyHoldingFact,
  deckOf,
  type GamePerson,
  type GamesState,
  type HeldDeck,
  type HoldingDeclaration,
  type HoldingFact,
  type HoldingPiece,
  handIn,
  type OpenGame,
  type PrivateHoldings,
  personOf,
  samePerson,
} from "@clockgrove/domain";
import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    holding: true;
  }
}

/** What a visitor does with a piece they hold unseen. `personId` is another visitor's persona. */
export type HoldingAction =
  | { readonly kind: "show" | "pass"; readonly pieceId: string; readonly personId: string }
  | { readonly kind: "play"; readonly pieceId: string };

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
      people: players.filter(({ status }) => status === "playing"),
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
  }: { readonly visitors: readonly GamePerson[]; readonly games: GamesState | undefined },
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
    const people =
      wanted.find((one) => one.of.holding === holding && one.of.gameId === gameId)?.people ?? [];
    const gone = hands.filter((hand) => !people.some((one) => samePerson(one, hand)));
    if (gone.length === hands.length) record({ action: "cleared", ...of });
    else for (const hand of gone) record({ action: "returned", ...of, by: personOf(hand) });
  }
  for (const { declaration, of, people } of wanted)
    for (const one of people) {
      const deck = deckOf(held, of.holding, of.gameId);
      if (handIn(deck, one)) continue;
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

/** Whether a visitor may do `action` with a piece, and what is recorded of it. */
export function decideHolding(
  held: PrivateHoldings | undefined,
  who: GamePerson & {
    readonly spaceId: string;
    readonly visitors: readonly (GamePerson & { readonly spaceId: string })[];
  },
  action: HoldingAction,
): ReturnType<typeof no> | { readonly ok: true; readonly fact: Moved } {
  const { spaceId } = who;
  const by = personOf(who);
  const { pieceId: piece } = action;
  const deck = held?.find((one) => handIn(one, by)?.pieces.includes(piece));
  // The same words whether or not there is such a piece, or someone else holds it.
  if (!deck) return no("not-held", "You hold no such piece.");
  const { holding, gameId } = deck;
  const fact = { holding, ...(gameId !== undefined && { gameId }), by, piece, spaceId };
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
  if (!own.length && !others.length) return undefined;
  return {
    pieces: own.flatMap(({ deck, hand }) =>
      hand.pieces.map((id) => ({
        ...holdingPiece(declared, deck, id),
        private: true as const,
      })),
    ),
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
      hands: deck.hands.map((hand) => ({ ...personOf(hand), pieces: named(hand.pieces) })),
      pile: named(deck.pile),
    };
  });

export type HoldingsRead = ReturnType<typeof holdingsRead>;

export const holdingFamily: VisitorFamily<"holding"> = {
  id: "holding",
  // `play` is the kind of playing a thing's media, which takes time, so playing a piece has its own.
  // `show` is already the kind of showing a character something, and takes none either.
  lengths: { pass: 0, "play-piece": 0 },
};
