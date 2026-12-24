import { fail } from "../../errors.js";
import { exact, text } from "../../validation/shape.js";
import { type GameFact, parseFact, parseUse, type uses } from "../acts.js";
import { bounded, code, LINE_LIMIT, list, reference } from "../parsing.js";
import type { GameSubject } from "../subject.js";

/** How a person came to know something. Nothing else gives know-how, a purchase included. */
export const knowHowCauses = ["taught", "read", "worked-out"] as const;
export type KnowHowCause = (typeof knowHowCauses)[number];

/** A named piece of know-how: the uses it opens, where it can be read, and what works it out. */
export interface KnowHowRule {
  readonly id: string;
  readonly name: string;
  readonly opens: readonly { readonly use: (typeof uses)[number]; readonly targetId: string }[];
  readonly readIn?: readonly string[];
  readonly workedOutBy?: GameFact;
}

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly knowHow?: readonly KnowHowRule[];
  }
}

// Decision: as many kinds of know-how as a character's `knew` lines.
const KNOW_HOW_LIMIT = 16;

export const knowHow: GameSubject<"knowHow"> = {
  order: 50,
  parse(value, path, game) {
    const { entities } = game;
    const ids = new Set<string>();
    const parsed = list(value, path).map((raw, i): KnowHowRule => {
      const at = `${path}[${i}]`;
      const rule = exact(raw, ["id", "name", "opens"], ["readIn", "workedOutBy"], at, code);
      const id = text(rule.id, `${at}.id`, code);
      if (ids.has(id)) fail(code, `${at}.id`, "duplicate know-how");
      ids.add(id);
      const opens = list(rule.opens, `${at}.opens`).map((entry, j) => {
        const where = `${at}.opens[${j}]`;
        const opened = exact(entry, ["use", "targetId"], [], where, code);
        return {
          use: parseUse(opened.use, `${where}.use`),
          targetId: reference(opened.targetId, `${where}.targetId`, entities),
        };
      });
      if (!opens.length) fail(code, `${at}.opens`, "expected at least one use it opens");
      const readIn = Object.hasOwn(rule, "readIn")
        ? list(rule.readIn, `${at}.readIn`).map((thing, j) =>
            reference(thing, `${at}.readIn[${j}]`, entities),
          )
        : undefined;
      if (readIn && !readIn.length) fail(code, `${at}.readIn`, "expected at least one thing");
      return {
        id,
        name: bounded(rule.name, `${at}.name`, LINE_LIMIT),
        opens,
        ...(readIn && { readIn }),
        ...(Object.hasOwn(rule, "workedOutBy") && {
          workedOutBy: parseFact(rule.workedOutBy, `${at}.workedOutBy`, game),
        }),
      };
    });
    if (!parsed.length || parsed.length > KNOW_HOW_LIMIT)
      fail(code, path, `expected 1 to ${KNOW_HOW_LIMIT} kinds of know-how`);
    return parsed;
  },
};
