import {
  type GameCondition,
  type GameDeclaration,
  type HoldingDeclaration,
  type HoldingPiece,
  MAX_HOLDING_PIECES,
  MAX_HOLDINGS,
} from "@clockgrove/domain";
import { fail } from "./errors.js";
import { exact, nonNegativeInteger, text } from "./validation/shape.js";

export type { HoldingDeclaration } from "@clockgrove/domain";

const CODE = "INVALID_POLICY";
/** As a private game's pieces and lines. */
const MAX_NAME = 64;
const MAX_DESCRIPTION = 500;

function short(value: unknown, path: string, most: number): string {
  const words = text(value, path, CODE);
  if (words.length > most) fail(CODE, path, `expected at most ${most} characters`);
  return words;
}

function each<T>(
  value: unknown,
  path: string,
  most: number,
  parse: (item: unknown, path: string) => T,
): T[] {
  if (!Array.isArray(value) || !value.length || value.length > most)
    return fail(CODE, path, `expected 1 to ${most} entries`);
  return value.map((item, i) => parse(item, `${path}[${i}]`));
}

/** Refuses holdings dealt to the players of a game the policy does not declare. */
export function checkHoldingGames(
  holdings: readonly HoldingDeclaration[] | undefined,
  path: string,
  games: readonly GameDeclaration[] = [],
): void {
  for (const game of games) {
    const decks = holdings?.filter((deck) => deck.game === game.id && deck.piles) ?? [];
    function check(condition: GameCondition, pile?: string): void {
      if (condition.is === "any" || condition.is === "all")
        return condition.of.forEach((child) => check(child, pile));
      if (condition.is === "not") return check(condition.of, pile);
      if (condition.is !== "move-is" && condition.is !== "player-laid") return;
      const target = condition.is === "player-laid" ? condition.pile : pile;
      const ids = condition.is === "player-laid" ? [condition.piece] : condition.pieces;
      if (
        !decks.some(
          (deck) =>
            (target === undefined || deck.piles?.some((one) => one.id === target)) &&
            ids.every((id) => deck.pieces.some((piece) => piece.id === id)),
        )
      )
        fail(CODE, path, `expected pieces of one table pile for ${game.id}`);
    }
    for (const point of game.score?.points ?? []) check(point.when);
    for (const ending of game.endings) check(ending.when);
    for (const rule of game.actRules ?? []) {
      check(rule.when, rule.pile);
      const card = rule.act === "lay" || rule.act === "draw-card";
      if (card ? !decks.length : !game.turns?.acts.includes(rule.act))
        fail(CODE, path, `unknown act in rule ${rule.id}`);
      if (
        rule.pile !== undefined &&
        (!card ||
          (!(rule.act === "draw-card" && rule.pile === "draw") &&
            !decks.some((deck) => deck.piles?.some((pile) => pile.id === rule.pile))))
      )
        fail(CODE, path, `unknown pile in rule ${rule.id}`);
    }
  }
  holdings?.forEach(({ game }, i) => {
    if (game !== undefined && !games.some(({ id }) => id === game))
      fail(CODE, `${path}[${i}].game`, "expected a declared game");
  });
}

/** Parse the optional `holdings` of a visitor policy; `checkHoldingGames` holds them to its games. */
export function parseHoldings(value: unknown, path: string): readonly HoldingDeclaration[] {
  const ids = new Set<string>();
  // An act names a piece alone, so no two of a pack share an id.
  const known = new Set<string>();
  const once = (seen: Set<string>, input: unknown, at: string) => {
    const id = short(input, at, MAX_NAME);
    if (seen.has(id)) fail(CODE, at, "expected distinct entries");
    seen.add(id);
    return id;
  };
  return each(value, path, MAX_HOLDINGS, (item, at) => {
    const raw = exact(
      item,
      ["id", "stream", "pieces", "deal", "outside"],
      ["game", "piles", "crossing"],
      at,
      CODE,
    );
    const pilesSeen = new Set(["draw"]);
    const piles =
      raw.piles === undefined
        ? undefined
        : each(raw.piles, `${at}.piles`, MAX_HOLDING_PIECES, (entry, inner) => {
            if (raw.game === undefined) fail(CODE, inner, "expected a game holding");
            const pile = exact(entry, ["id", "face"], [], inner, CODE);
            const face = pile.face;
            if (face !== "up" && face !== "down") return fail(CODE, inner, "expected up or down");
            return { id: once(pilesSeen, pile.id, `${inner}.id`), face } as const;
          });
    const id = once(ids, raw.id, `${at}.id`);
    const pieces = each(
      raw.pieces,
      `${at}.pieces`,
      MAX_HOLDING_PIECES,
      (one, inner): HoldingPiece => {
        const piece = exact(one, ["id", "name"], ["article", "description"], inner, CODE);
        return {
          id: once(known, piece.id, `${inner}.id`),
          name: short(piece.name, `${inner}.name`, MAX_NAME),
          ...(piece.article !== undefined && {
            article: short(piece.article, `${inner}.article`, MAX_NAME),
          }),
          ...(piece.description !== undefined && {
            description: short(piece.description, `${inner}.description`, MAX_DESCRIPTION),
          }),
        };
      },
    );
    const deal = nonNegativeInteger(raw.deal, `${at}.deal`, CODE);
    if (deal < 1 || deal > pieces.length)
      fail(CODE, `${at}.deal`, "expected 1 to the number of pieces");
    const { outside, crossing } = raw;
    if (
      crossing !== undefined &&
      crossing !== "keep" &&
      crossing !== "return" &&
      crossing !== "carry"
    )
      return fail(CODE, `${at}.crossing`, 'expected "keep", "return" or "carry"');
    if (outside !== "count" && outside !== "nothing")
      return fail(CODE, `${at}.outside`, 'expected "count" or "nothing"');
    return {
      id,
      stream: text(raw.stream, `${at}.stream`, CODE),
      pieces,
      deal,
      outside,
      ...(crossing !== undefined && { crossing }),
      ...(piles && { piles }),
      ...(raw.game !== undefined && { game: text(raw.game, `${at}.game`, CODE) }),
    };
  });
}
