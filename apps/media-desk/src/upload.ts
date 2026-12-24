// The one-time upload page: a player whose app can't send a file opens it from a link the world
// gave them. The link carries the upload ticket in its fragment, so no server or log sees it. The
// page holds nothing but its own words, styles and scripts, and asks nothing of any other place.
import { readFileSync } from "node:fs";
import type { RefusalCategory } from "./refusals.js";

/**
 * Decision: a page upload's answer is kept for a day, as long as the holding place keeps a file,
 * so the player has a day to bring the item in from their app.
 */
export const PAGE_ANSWER_MS = 86_400_000;

/**
 * What the desk answered one page upload, kept for the world to read under the id its ticket gives
 * an item, which no other world's, sender's or ticket's upload shares.
 */
export type PageAnswer = { readonly item: string } & (
  | { readonly status: "passed"; readonly receipt: string }
  | { readonly status: "refused"; readonly category: RefusalCategory; readonly reason: string }
);

/**
 * The answer the world reads: nothing, or nothing any more, is `waiting`. `item` is the id of what
 * the ticket's upload left or will leave, whichever way it was sent and however long ago, so the
 * world can always have it erased.
 */
export type PageAnswerView = { readonly item: string } & (
  | { readonly status: "waiting" }
  | { readonly status: "passed"; readonly receipt: string }
  | { readonly status: "refused"; readonly category: RefusalCategory; readonly reason: string }
);

/**
 * Answers of page uploads, by item id. `record` keeps one until `untilMs`; `read` gives it back any
 * number of times before then; `erase` resolves only once nothing of it is left, since a pass's
 * receipt holds the item's words. Shared by every desk on the store and kept across restarts.
 */
export interface PageAnswers {
  record(answer: PageAnswer, untilMs: number): Promise<void>;
  read(item: string, atMs: number): Promise<PageAnswer | undefined>;
  erase(item: string): Promise<void>;
}

/** One process's memory: enough for a single desk and for tests. */
export function memoryPageAnswers(): PageAnswers {
  const answers = new Map<string, { answer: PageAnswer; until: number }>();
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

/** The page's own files; nothing else is served under `/upload`. */
const ASSETS = {
  "/upload": { file: "page.html", type: "text/html; charset=utf-8" },
  "/upload/page.css": { file: "page.css", type: "text/css; charset=utf-8" },
  "/upload/page.js": { file: "page.js", type: "text/javascript; charset=utf-8" },
  "/upload/say.js": { file: "say.js", type: "text/javascript; charset=utf-8" },
} as const;

/**
 * Only this desk's own files, and only a `fetch` back to it: no other content, font, frame,
 * image or tracker can load, and the page can't be framed or post a form anywhere.
 */
export const PAGE_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
  "form-action 'none'; frame-ancestors 'none'; base-uri 'none'";

export const PAGE_HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": PAGE_POLICY,
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(self), microphone=(self), geolocation=()",
  "cache-control": "no-store",
};

export interface PageFile {
  readonly type: string;
  readonly body: Buffer;
}

/** Reads the page's files once, so a missing file stops the desk at start, not a player later. */
export function loadUploadPage(): ReadonlyMap<string, PageFile> {
  return new Map(
    Object.entries(ASSETS).map(([path, asset]) => [
      path,
      { type: asset.type, body: readFileSync(new URL(`./upload/${asset.file}`, import.meta.url)) },
    ]),
  );
}
