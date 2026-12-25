// What the desk answered each file the world passed it, kept so the world can read it again: the
// world's own request may end before a long check does.
import type { RefusalCategory } from "./refusals.js";

/**
 * Decision: an answer is kept for a day, as long as the holding place keeps a file, so the player
 * has a day to bring the item in from their app.
 */
export const ANSWER_MS = 86_400_000;

/**
 * What the desk answered one file, kept for the world to read under the id its intake request gives
 * an item, which no other world's, sender's or request's file shares.
 */
export type DeskAnswer = { readonly item: string } & (
  | { readonly status: "passed"; readonly receipt: string }
  | { readonly status: "refused"; readonly category: RefusalCategory; readonly reason: string }
);

/**
 * The answer the world reads: nothing, or nothing any more, is `waiting`. `item` is the id of what
 * the intake request's file left or will leave, however long ago it was sent, so the
 * world can always have it erased.
 */
export type DeskAnswerView = { readonly item: string } & (
  | { readonly status: "waiting" }
  | { readonly status: "passed"; readonly receipt: string }
  | { readonly status: "refused"; readonly category: RefusalCategory; readonly reason: string }
);

/**
 * The desk's answers, by item id. `record` keeps one until `untilMs`; `read` gives it back any
 * number of times before then; `erase` resolves only once nothing of it is left, since a pass's
 * receipt holds the item's words. Shared by every desk on the store and kept across restarts.
 */
export interface DeskAnswers {
  record(answer: DeskAnswer, untilMs: number): Promise<void>;
  read(item: string, atMs: number): Promise<DeskAnswer | undefined>;
  erase(item: string): Promise<void>;
}

/** One process's memory: enough for a single desk and for tests. */
export function memoryAnswers(): DeskAnswers {
  const answers = new Map<string, { answer: DeskAnswer; until: number }>();
  return {
    async record(answer, untilMs) {
      answers.set(answer.item, { answer, until: untilMs });
    },
    async read(item, atMs) {
      for (const [id, kept] of answers) if (kept.until <= atMs) answers.delete(id);
      return answers.get(item)?.answer;
    },
    async erase(item) {
      answers.delete(item);
    },
  };
}
