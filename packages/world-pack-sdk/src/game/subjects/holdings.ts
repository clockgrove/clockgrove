import { fail } from "../../errors.js";
import { exact, text } from "../../validation/shape.js";
import { type GameFact, parseFact } from "../acts.js";
import { bounded, code, LINE_LIMIT, list, positive, reference } from "../parsing.js";
import type { GameReading, GameSubject } from "../subject.js";

/** One piece a visitor can hold unseen: a card, a role, a sealed bid. */
export interface HoldingPiece {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

/**
 * What each visitor holds that only they and the rules know: `pieces` shuffled from the named
 * random `stream`, `deal` of them to each visitor, `outside` what the others can tell of a holding,
 * and `needs` the acts that a visitor without a piece is refused.
 */
export interface PrivateGameHoldings {
  readonly stream: string;
  readonly pieces: readonly HoldingPiece[];
  readonly deal: number;
  readonly outside: "count" | "nothing";
  readonly needs?: readonly {
    readonly when: Exclude<GameFact, { kind: "sound-stopped" | "sound-returned" }>;
    readonly piece: string;
    readonly refusal: string;
  }[];
}

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly holdings?: PrivateGameHoldings;
  }
}

// A shuffle draws once per piece; a hand stays small enough to read in one answer.
export const HOLDING_PIECES_CEILING = 64;
const PIECE_NAME_LIMIT = 64;

type ActFact = NonNullable<PrivateGameHoldings["needs"]>[number]["when"];
const isAct = (fact: GameFact): fact is ActFact =>
  fact.kind !== "sound-stopped" && fact.kind !== "sound-returned";

function parseHoldings(value: unknown, path: string, game: GameReading): PrivateGameHoldings {
  const raw = exact(value, ["stream", "pieces", "deal", "outside"], ["needs"], path, code);
  const stream = text(raw.stream, `${path}.stream`, code);
  const ids = new Set<string>();
  const pieces = list(raw.pieces, `${path}.pieces`).map((entry, i) => {
    const at = `${path}.pieces[${i}]`;
    const piece = exact(entry, ["id", "name"], ["description"], at, code);
    const id = text(piece.id, `${at}.id`, code);
    if (ids.has(id)) fail(code, `${at}.id`, "duplicate piece");
    ids.add(id);
    return {
      id,
      name: bounded(piece.name, `${at}.name`, PIECE_NAME_LIMIT),
      ...(Object.hasOwn(piece, "description") && {
        description: bounded(piece.description, `${at}.description`, LINE_LIMIT),
      }),
    };
  });
  if (!pieces.length || pieces.length > HOLDING_PIECES_CEILING)
    fail(code, `${path}.pieces`, `expected 1 to ${HOLDING_PIECES_CEILING} pieces`);
  const deal = positive(raw.deal, `${path}.deal`);
  if (deal > pieces.length) fail(code, `${path}.deal`, "expected at most the number of pieces");
  const outside = raw.outside;
  if (outside !== "count" && outside !== "nothing")
    fail(code, `${path}.outside`, 'expected "count" or "nothing"');
  const needs = Object.hasOwn(raw, "needs")
    ? list(raw.needs, `${path}.needs`).map((entry, i) => {
        const at = `${path}.needs[${i}]`;
        const need = exact(entry, ["when", "piece", "refusal"], [], at, code);
        const when = parseFact(need.when, `${at}.when`, game);
        // A sound changes after an act; only the act itself can be refused.
        if (!isAct(when)) return fail(code, `${at}.when.kind`, "expected an act a visitor takes");
        return {
          when,
          piece: reference(need.piece, `${at}.piece`, ids),
          refusal: bounded(need.refusal, `${at}.refusal`, LINE_LIMIT),
        };
      })
    : undefined;
  return { stream, pieces, deal, outside, ...(needs && { needs }) };
}

export const holdings: GameSubject<"holdings"> = { order: 160, parse: parseHoldings };
