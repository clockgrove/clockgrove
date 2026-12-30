// package-export: *

import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import { MAX_GAMES_AT_ONCE, personOf, samePerson } from "./game-option.js";
import { type GamePerson } from "./games.js";

/** Something a visitor can hold unseen: a card, a role, a sealed bid. */
export interface HoldingPiece {
  readonly id: string;
  readonly name: string;
  readonly article?: string;
  readonly description?: string;
}

/** Pieces a pack deals out, each for its holder alone. */
export interface HoldingDeclaration {
  /** On crossing to another place, keep here for return, hand back (default), or take along. */
  readonly crossing?: "keep" | "return" | "carry";
  readonly piles?: readonly { readonly id: string; readonly face: "up" | "down" }[];
  readonly id: string;
  /** The named random stream of the world they are shuffled from. */
  readonly stream: string;
  readonly pieces: readonly HoldingPiece[];
  /** How many each holder is dealt. */
  readonly deal: number;
  /** What the others can tell of a hand: how many pieces are in it, or nothing. */
  readonly outside: "count" | "nothing";
  /** The game whose players are dealt them, afresh each time; absent, every visitor of the world. */
  readonly game?: string;
}

/** The same private warning accompanies a deal and the holder's later looks. */
export function handCrossing(declared: readonly HoldingDeclaration[] | undefined, holding: string) {
  const rule = declared?.find((one) => one.id === holding);
  const disposition = rule?.crossing ?? "return";
  const notice = {
    keep: rule?.game
      ? "If you cross to another place, your hand stays here until you return, leave the world or the game ends."
      : "If you cross to another place, your hand stays here until you return or leave the world.",
    return: "If you cross to another place, your hand will go back to the deck.",
    carry: "If you cross to another place, your hand will come with you.",
  }[disposition];
  return { disposition, notice };
}

/** The limits below are decisions of issue 2184: they bound what one act deals and a state holds. */
export const MAX_HOLDINGS = 16;
export const MAX_HELD_DECKS = MAX_HOLDINGS * (MAX_GAMES_AT_ONCE + 1);
export const MAX_HOLDING_PIECES = 64;

/** What one person holds of a deck, in the order it came to them. */
export interface PrivateHand extends GamePerson {
  /** Nobody but its holder may be shown it; the world's owner reads it on record. */
  readonly for: "holder";
  /** A departure locks the pieces until its answer, or until the holder comes back. */
  readonly away?: {
    readonly departure: string;
    readonly crossing: NonNullable<HoldingDeclaration["crossing"]>;
  };
  /** A game hand carried beyond its table. */
  readonly travelling?: true;
  readonly pieces: readonly string[];
}

export interface HeldDeck {
  /** Top first within each pile. The draw pile stays in pile. */
  readonly table?: readonly {
    readonly piece: string;
    readonly pile: string;
    readonly face: "up" | "down";
    readonly by: GamePerson;
  }[];
  /** The declaration it was dealt from. */
  readonly holding: string;
  readonly gameId?: string;
  /** The pieces nobody holds or has played, the next to be dealt first. */
  readonly pile: readonly string[];
  readonly hands: readonly PrivateHand[];
}

/** Every deck in use, in the order first dealt. */
export type PrivateHoldings = readonly HeldDeck[];

type OfDeck = { readonly holding: string; readonly gameId?: string };

/** What a private `visitor.holding` event records. */
export type HoldingFact = OfDeck &
  (
    | {
        readonly action: "reserved";
        readonly by: GamePerson;
        readonly away: NonNullable<PrivateHand["away"]>;
      }
    | {
        readonly action: "restored";
        readonly travelling?: true;
        readonly by: GamePerson;
        readonly to: GamePerson;
      }
    | { readonly action: "released"; readonly by: GamePerson }
    | {
        readonly action: "dealt";
        readonly travelling?: true;
        readonly by: GamePerson;
        readonly pieces: readonly string[];
        /** The pieces left after it. */
        readonly pile: readonly string[];
      }
    | {
        readonly action: "laid";
        readonly by: GamePerson;
        readonly pieces: readonly string[];
        readonly pile: string;
        readonly face: "up" | "down";
        readonly spaceId: string;
        readonly gameId: string;
      }
    | {
        readonly action: "drew";
        readonly by: GamePerson;
        readonly piece: string;
        readonly pile: string;
        readonly spaceId: string;
        readonly gameId: string;
      }
    /** Their pieces go under the pile. */
    | { readonly action: "returned"; readonly by: GamePerson }
    /** The deck is put away with every hand of it. */
    | { readonly action: "cleared" }
    | {
        readonly action: "shown" | "passed";
        readonly by: GamePerson;
        readonly to: GamePerson;
        readonly piece: string;
        readonly spaceId: string;
      }
    | {
        readonly action: "played";
        readonly by: GamePerson;
        readonly piece: string;
        readonly spaceId: string;
      }
  );

const id = z.string().min(1);
const person = z.strictObject({ principalId: id, worldMembershipId: id, personaId: id });
const pieces = z
  .array(id)
  .max(MAX_HOLDING_PIECES)
  .refine((ids) => new Set(ids).size === ids.length, "must be distinct");
const deck = { holding: id, gameId: id.optional() };

const face = z.enum(["up", "down"]);
const tablePile = id.refine((value) => value !== "draw");
const away = z.strictObject({ departure: id, crossing: z.enum(["keep", "return", "carry"]) });
const travelling = z.literal(true).optional();
const holdingsSchema = z
  .array(
    z
      .strictObject({
        ...deck,
        pile: pieces,
        table: z
          .array(z.strictObject({ piece: id, pile: tablePile, face, by: person }))
          .min(1)
          .max(MAX_HOLDING_PIECES)
          .optional(),
        hands: z
          .array(
            z.strictObject({
              ...person.shape,
              for: z.literal("holder"),
              pieces,
              away: away.optional(),
              travelling,
            }),
          )
          .min(1),
      })
      .refine(({ pile, hands, table, gameId }) => {
        if (table && !gameId) return false;
        const all = [
          ...pile,
          ...(table ?? []).map((card) => card.piece),
          ...hands.flatMap((hand) => hand.pieces),
        ];
        return new Set(all).size === all.length;
      }, "a piece is in one place"),
  )
  .min(1)
  .max(MAX_HELD_DECKS);

const factSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("laid"),
    holding: id,
    gameId: id,
    by: person,
    pieces: pieces.refine((ids) => ids.length > 0),
    pile: tablePile,
    face,
    spaceId: id,
  }),
  z.strictObject({
    action: z.literal("drew"),
    holding: id,
    gameId: id,
    by: person,
    piece: id,
    pile: id,
    spaceId: id,
  }),
  z.strictObject({ action: z.literal("reserved"), ...deck, by: person, away }),
  z.strictObject({ action: z.literal("restored"), ...deck, travelling, by: person, to: person }),
  z.strictObject({ action: z.literal("released"), ...deck, by: person }),
  z.strictObject({
    action: z.literal("dealt"),
    ...deck,
    by: person,
    pieces,
    pile: pieces,
    travelling,
  }),
  z.strictObject({ action: z.literal("returned"), ...deck, by: person }),
  z.strictObject({ action: z.literal("cleared"), ...deck }),
  z.strictObject({
    action: z.enum(["shown", "passed"]),
    ...deck,
    by: person,
    to: person,
    piece: id,
    spaceId: id,
  }),
  z.strictObject({ action: z.literal("played"), ...deck, by: person, piece: id, spaceId: id }),
]);

export function validatePrivateHoldings(value: unknown): asserts value is PrivateHoldings {
  const parsed = holdingsSchema.safeParse(value);
  if (!parsed.success)
    throw new DomainValidationError(
      ["state.privateHoldings", ...parsed.error.issues[0]!.path.map(String)].join("."),
      "invalid private holdings",
    );
}

export function decodeHoldingFact(value: unknown): HoldingFact {
  const parsed = factSchema.safeParse(value);
  if (!parsed.success) throw new DomainValidationError("visitor.holding", "invalid holding fact");
  return parsed.data as HoldingFact;
}

const ofDeck = (one: OfDeck, two: OfDeck) =>
  one.holding === two.holding && one.gameId === two.gameId;

/** The deck of `holding`, for one game where it is dealt to a game's players. */
export const deckOf = (
  held: PrivateHoldings | undefined,
  holding: string,
  gameId?: string,
): HeldDeck | undefined => held?.find((one) => ofDeck(one, { holding, gameId } as OfDeck));

export const handIn = (deck: HeldDeck | undefined, who: GamePerson): PrivateHand | undefined =>
  deck?.hands.find((hand) => !hand.away && samePerson(hand, who));

/** `state` with these holdings, or without any once nothing is dealt. */
export function withPrivateHoldings<
  State extends { readonly privateHoldings?: PrivateHoldings | undefined },
>(state: State, held: PrivateHoldings | undefined): State {
  const { privateHoldings: _before, ...rest } = state;
  return { ...rest, ...(held && { privateHoldings: held }) } as State;
}

/** The holdings as `fact` leaves them; `undefined` once nothing is dealt. */
export function applyHoldingFact(
  held: PrivateHoldings = [],
  fact: HoldingFact,
): PrivateHoldings | undefined {
  const { holding, gameId } = fact;
  const at = deckOf(held, holding, gameId);
  const refuse = (message: string): never => {
    throw new DomainValidationError("visitor.holding", message);
  };
  const others = held.filter((one) => one !== at);
  if (fact.action === "dealt") {
    if (at?.hands.some((hand) => samePerson(hand, fact.by))) refuse("already dealt a hand");
    const hand: PrivateHand = {
      ...personOf(fact.by),
      for: "holder",
      pieces: fact.pieces,
      ...(fact.travelling && { travelling: true }),
    };
    const dealt: HeldDeck = {
      holding,
      ...(gameId !== undefined && { gameId }),
      pile: fact.pile,
      ...(at?.table && { table: at.table }),
      hands: [...(at?.hands ?? []), hand],
    };
    return at ? held.map((one) => (one === at ? dealt : one)) : [...held, dealt];
  }
  if (!at) return refuse("no such deck");
  if (fact.action === "cleared") return others.length ? others : undefined;

  const changed = (next: Partial<HeldDeck>) =>
    held.map((one) => (one === at ? { ...at, ...next } : one));
  if (fact.action === "restored" || fact.action === "released") {
    const hand = at.hands.find((one) => samePerson(one, fact.by));
    if (!hand?.away) return refuse("no hand on the way");
    const { away, ...present } = hand;
    if (fact.action === "restored") {
      if (fact.to.principalId !== hand.principalId) return refuse("different holder");
      return changed({
        hands: at.hands.map((one) =>
          one === hand
            ? { ...present, ...personOf(fact.to), ...(fact.travelling && { travelling: true }) }
            : one,
        ),
      });
    }
    const hands = at.hands.filter((one) => one !== hand);
    if (!hands.length) return others.length ? others : undefined;
    return changed({
      hands,
      pile: away.crossing === "carry" ? at.pile : [...at.pile, ...hand.pieces],
    });
  }
  const from = handIn(at, fact.by);
  if (!from) return refuse("holds no hand");
  if (fact.action === "reserved")
    return changed({
      hands: at.hands.map((one) => (one === from ? { ...one, away: fact.away } : one)),
    });
  if (fact.action === "returned") {
    const hands = at.hands.filter((hand) => hand !== from);
    return hands.length ? changed({ hands, pile: [...at.pile, ...from.pieces] }) : refuse("last");
  }
  if (fact.action === "laid") {
    const ids = new Set(fact.pieces);
    if (
      !ids.size ||
      ids.size !== fact.pieces.length ||
      fact.pieces.some((id) => !from.pieces.includes(id))
    )
      return refuse("invalid lay");
    const laid = fact.pieces.map((piece) => ({
      piece,
      pile: fact.pile,
      by: fact.by,
      face: fact.face,
    }));
    return changed({
      table: [...laid, ...(at.table ?? [])],
      hands: at.hands.map((hand) =>
        hand === from ? { ...hand, pieces: hand.pieces.filter((id) => !ids.has(id)) } : hand,
      ),
    });
  }
  if (fact.action === "drew") {
    const stock = fact.pile === "draw";
    const top = stock ? at.pile[0] : at.table?.find((card) => card.pile === fact.pile)?.piece;
    if (top !== fact.piece) return refuse("not the top piece");
    const hands = at.hands.map((hand) =>
      hand === from ? { ...hand, pieces: [...hand.pieces, fact.piece] } : hand,
    );
    if (stock) return changed({ hands, pile: at.pile.slice(1) });
    const { table, ...rest } = at;
    const left = table?.filter((card) => card.piece !== top);
    return held.map((one) =>
      one === at ? { ...rest, hands, ...(left?.length && { table: left }) } : one,
    );
  }
  if (!from.pieces.includes(fact.piece)) refuse("holds no such piece");
  if (fact.action === "shown") return held;
  const to = fact.action === "passed" ? handIn(at, fact.to) : undefined;
  if (fact.action === "passed" && (!to || to === from)) refuse("nobody to pass to");
  return changed({
    hands: at.hands.map((hand) =>
      hand === from
        ? { ...hand, pieces: hand.pieces.filter((one) => one !== fact.piece) }
        : hand === to
          ? { ...hand, pieces: [...hand.pieces, fact.piece] }
          : hand,
    ),
  });
}
