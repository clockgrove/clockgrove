import { fail } from "../../errors.js";
import { exact, text } from "../../validation/shape.js";
import { type GameFact, parseFact, type SkillResult } from "../acts.js";
import { bounded, code, LINE_LIMIT, list } from "../parsing.js";
import type { GameSubject } from "../subject.js";

/** The acts a test of skill can cover: a visitor's own act, never a hearing or another result. */
export type SkillAct = Exclude<GameFact, { kind: "sound-stopped" | "sound-returned" | "skill" }>;

/** One result a test of skill allows: whether the act's own effect takes place, and the words. */
export interface SkillOutcome {
  readonly happens: boolean;
  readonly words: string;
}

/** A test of skill: the act it covers, what the player does, and what each try allows. */
export interface SkillTest {
  readonly id: string;
  readonly act: SkillAct;
  readonly does: string;
  readonly good: SkillOutcome;
  readonly fair: SkillOutcome;
  readonly poor: SkillOutcome;
}

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly skillTests?: readonly SkillTest[];
  }
}

const claimed = (fact: GameFact) => fact.kind === "skill" && fact.result !== "fair";

export const skillTests: GameSubject<"skillTests"> = {
  order: 10,
  parse(value, path, game) {
    const testIds = new Set<string>();
    const parsed = list(value, path).map((raw, i): SkillTest => {
      const at = `${path}[${i}]`;
      const test = exact(raw, ["id", "act", "does", "good", "fair", "poor"], [], at, code);
      const id = text(test.id, `${at}.id`, code);
      if (testIds.has(id)) fail(code, `${at}.id`, "duplicate test of skill");
      testIds.add(id);
      const act = parseFact(test.act, `${at}.act`, game, testIds);
      if (act.kind === "sound-stopped" || act.kind === "sound-returned" || act.kind === "skill")
        fail(code, `${at}.act.kind`, "expected a visitor's own act");
      const covered = act as SkillAct;
      const outcome = (value: unknown, result: SkillResult): SkillOutcome => {
        const entry = exact(value, ["happens", "words"], [], `${at}.${result}`, code);
        if (typeof entry.happens !== "boolean")
          fail(code, `${at}.${result}.happens`, "expected a boolean");
        return {
          happens: entry.happens,
          words: bounded(entry.words, `${at}.${result}.words`, LINE_LIMIT),
        };
      };
      return {
        id,
        act: covered,
        does: bounded(test.does, `${at}.does`, LINE_LIMIT),
        good: outcome(test.good, "good"),
        fair: outcome(test.fair, "fair"),
        poor: outcome(test.poor, "poor"),
      };
    });
    if (!parsed.length) fail(code, path, "expected at least one test of skill");
    const acts = new Set<string>();
    parsed.forEach(({ act }, i) => {
      const key = JSON.stringify(act);
      if (acts.has(key)) fail(code, `${path}[${i}].act`, "another test covers this act");
      acts.add(key);
    });
    // A claimed try is the player's own word, so it never stands where a score is ranked.
    if (game.declares("ranks")) fail(code, path, "a ranked game cannot take tests of skill");
    return parsed;
  },
  settle: {
    order: 80,
    check(parsed, path, game) {
      // Without an app that runs a test, every try takes its fair result, and the game must still
      // be one a player can finish: the fair result lets the act happen, and the win never waits on
      // a result only a claim reaches.
      parsed.forEach(({ fair }, i) => {
        if (!fair.happens)
          fail(code, `${path}[${i}].fair.happens`, "a fair try must let the act happen");
      });
      const won = game.read("win");
      const points = game.read("points");
      if (won && "points" in won) {
        won.points.forEach((id, i) => {
          if (claimed(points!.find((point) => point.id === id)!.when))
            fail(
              code,
              `${game.path}.win.points[${i}]`,
              "the win cannot wait on a good or poor try",
            );
        });
      } else if (won && claimed(won))
        fail(code, `${game.path}.win`, "the win cannot wait on a good or poor try");
    },
  },
};
