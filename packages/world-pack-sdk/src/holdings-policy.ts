import {
  type GameCondition,
  type GameDeclaration,
  type HoldingDeclaration,
  type HoldingPiece,
  MAX_HOLDING_PIECES,
  MAX_HOLDINGS,
} from "@clockgrove/domain";
import {
  checkGroup,
  fail,
  forEachEntry,
  isFaulty,
  type Report,
  readEntries,
  unreadIn,
} from "./errors.js";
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

function each<T extends object>(
  report: Report,
  value: unknown,
  path: string,
  most: number,
  parse: (item: unknown, path: string, report: Report) => T,
): T[] {
  if (!Array.isArray(value) || !value.length || value.length > most)
    return fail(CODE, path, `expected 1 to ${most} entries`);
  return readEntries(report, value, (item, i, note) => parse(item, `${path}[${i}]`, note));
}

/** Refuses holdings of an undeclared game, and act rules on piles, pieces and acts a game lacks. */
export function checkHoldingGames(
  holdings: readonly HoldingDeclaration[] | undefined,
  path: string,
  games: readonly GameDeclaration[] = [],
  report: Report = fail,
): void {
  forEachEntry(games, (game, i) => {
    const own = `${path}.games[${i}]`;
    const decks = holdings?.filter((deck) => deck.game === game.id && deck.piles) ?? [];
    // What a holding with a fault lacks cannot be told.
    const unsure = holdings?.some(
      (deck) => isFaulty(deck) && (deck.game === undefined || deck.game === game.id),
    );
    function check(condition: GameCondition, at: string, pile?: string): void {
      if (condition.is === "any" || condition.is === "all")
        return condition.of.forEach((child, j) => check(child, `${at}.of[${j}]`, pile));
      if (condition.is === "not") return check(condition.of, `${at}.of`, pile);
      if (condition.is !== "move-is" && condition.is !== "player-laid") return;
      const target = condition.is === "player-laid" ? condition.pile : pile;
      const ids = condition.is === "player-laid" ? [condition.piece] : condition.pieces;
      if (
        !unsure &&
        !decks.some(
          (deck) =>
            (target === undefined || deck.piles?.some((one) => one.id === target)) &&
            ids.every((id) => deck.pieces.some((piece) => piece.id === id)),
        )
      )
        report(CODE, at, `expected pieces of one table pile for ${game.id}`);
    }
    game.score?.points.forEach(({ when }, j) => check(when, `${own}.score.points[${j}].when`));
    game.endings.forEach(({ when }, j) => check(when, `${own}.endings[${j}].when`));
    game.actRules?.forEach((rule, j) => {
      const at = `${own}.actRules[${j}]`;
      const named = decks.some((deck) => deck.piles?.some((pile) => pile.id === rule.pile));
      // An unknown pile is the rule's own fault, not its condition's.
      check(rule.when, `${at}.when`, named ? rule.pile : undefined);
      if (!rule.act) return;
      const card = rule.act === "lay" || rule.act === "draw-card";
      const allowed = card
        ? unsure || decks.length > 0
        : (game.turns?.acts.includes(rule.act) ?? unreadIn(game).has("turns"));
      if (!allowed) report(CODE, `${at}.act`, `unknown act in rule ${rule.id}`);
      if (
        rule.pile !== undefined &&
        (!card || (!unsure && !(rule.act === "draw-card" && rule.pile === "draw") && !named))
      )
        report(CODE, `${at}.pile`, `unknown pile in rule ${rule.id}`);
    });
  });
  forEachEntry(holdings, ({ game }, i) => {
    if (game !== undefined && !games.some(({ id }) => id === game))
      report(CODE, `${path}.holdings[${i}].game`, "expected a declared game");
  });
}

/** Parse the optional `holdings` of a visitor policy; `checkHoldingGames` holds them to its games. */
export function parseHoldings(
  value: unknown,
  path: string,
  tell: Report = fail,
): readonly HoldingDeclaration[] {
  const ids = new Set<string>();
  // An act names a piece alone, so no two of a pack share an id.
  const known = new Set<string>();
  const once = (seen: Set<string>, input: unknown, at: string, report: Report) => {
    const id = short(input, at, MAX_NAME);
    if (seen.has(id)) report(CODE, at, "expected distinct entries");
    seen.add(id);
    return id;
  };
  return each(tell, value, path, MAX_HOLDINGS, (item, at, report) => {
    const attempt = <T>(read: () => T) => checkGroup(report, read);
    const raw = exact(
      item,
      ["id", "stream", "pieces", "deal", "outside"],
      ["game", "piles", "crossing"],
      at,
      CODE,
      report,
    );
    const pilesSeen = new Set(["draw"]);
    const readPiles = () =>
      each(report, raw.piles, `${at}.piles`, MAX_HOLDING_PIECES, (entry, inner, note) => {
        if (raw.game === undefined) note(CODE, inner, "expected a game holding");
        const pile = exact(entry, ["id", "face"], [], inner, CODE, note);
        const face = pile.face === "up" ? "up" : "down";
        if (Object.hasOwn(pile, "face") && pile.face !== face)
          note(CODE, inner, "expected up or down");
        return { id: once(pilesSeen, pile.id, `${inner}.id`, note), face } as const;
      });
    const piles = raw.piles === undefined ? undefined : attempt(readPiles);
    const id = attempt(() => once(ids, raw.id, `${at}.id`, report)) ?? "";
    const readPieces = () =>
      each(
        report,
        raw.pieces,
        `${at}.pieces`,
        MAX_HOLDING_PIECES,
        (one, inner, note): HoldingPiece => {
          const piece = exact(one, ["id", "name"], ["article", "description"], inner, CODE, note);
          const words = (key: "name" | "article" | "description", most: number) =>
            piece[key] === undefined
              ? undefined
              : checkGroup(note, () => short(piece[key], `${inner}.${key}`, most));
          const id = once(known, piece.id, `${inner}.id`, note);
          const name = words("name", MAX_NAME) ?? id;
          const article = words("article", MAX_NAME);
          const description = words("description", MAX_DESCRIPTION);
          return {
            id,
            name,
            ...(article !== undefined && { article }),
            ...(description !== undefined && { description }),
          };
        },
      );
    const pieces = attempt(readPieces);
    const deal = attempt(() => nonNegativeInteger(raw.deal, `${at}.deal`, CODE));
    const most = pieces && Array.isArray(raw.pieces) ? raw.pieces.length : MAX_HOLDING_PIECES;
    if (deal !== undefined && (deal < 1 || deal > most))
      report(CODE, `${at}.deal`, "expected 1 to the number of pieces");
    const { outside, crossing } = raw;
    const kept = crossing === "keep" || crossing === "return" || crossing === "carry";
    if (crossing !== undefined && !kept)
      report(CODE, `${at}.crossing`, 'expected "keep", "return" or "carry"');
    if (outside !== "count" && outside !== "nothing")
      report(CODE, `${at}.outside`, 'expected "count" or "nothing"');
    const game =
      raw.game === undefined ? undefined : attempt(() => text(raw.game, `${at}.game`, CODE));
    return {
      id,
      stream: attempt(() => text(raw.stream, `${at}.stream`, CODE)) ?? "",
      pieces: pieces ?? [],
      deal: deal ?? 1,
      outside: outside === "count" ? outside : "nothing",
      ...(kept && { crossing }),
      ...(piles && { piles }),
      ...(game !== undefined && { game }),
    };
  });
}
