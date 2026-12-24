// Paintings of what a visitor perceives, and comic strips of a return. Each starts from the drawn
// picture of its moment, is read back by a second model and is sent only when code finds the reading
// exactly the record; otherwise the drawn picture is sent. Every call goes through the desk's making,
// so it spends from the owner's one budget.
import { createHash } from "node:crypto";
import type { PrivateGameAnswer } from "@clockgrove/client";
import type { Desk, PassHolder } from "../desk.js";
import type { MadeMedia, Making, PaintingShelf } from "../ports.js";
import { altText } from "./alt.js";
import { draw } from "./draw.js";
import type { Look } from "./look.js";
import {
  BOARD_FACTS,
  compare,
  type Facts,
  factBoard,
  factsOf,
  paintRequest,
  readRequest,
} from "./paint.js";
import { buildView, decodeAnswer, decodeSeen, type View } from "./view.js";

/** Decision: one image call and its readings take well under this; a look is a pause in play. */
export const PAINT_DEADLINE_MS = 90_000;
/** From the issue: a strip has at most six panels. */
export const MAX_PANELS = 6;
/** The one dark picture, the same bytes in every dark place: nothing of the place is shown. */
export const DARK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><rect width="512" height="512" fill="#000000"/></svg>';
export const DARK_ALT = "It is dark.";
/** The first words of every AI-made picture's alt text. */
export const AI_LABEL = "Made by AI.";
// Assetgrove's AI mark: the IPTC digital source type of a picture a model made.
const AI_MARK = "trainedAlgorithmicMedia";

/** Why the visitor asked: they looked around, or came back. A move asks only for the drawn picture. */
export type Asked = "look" | "return";
/** Why a drawn picture was sent instead of a painting. */
export type Unpainted =
  | "unchanged"
  | "off"
  | "budget"
  | "unqualified"
  | "failed"
  | "unmarked"
  | "mismatch"
  | "cant-tell"
  | "timeout";

export type Shown =
  | {
      readonly painted: true;
      readonly madeBy: "ai";
      readonly type: string;
      /** The painting's bytes in base64, carrying the AI mark. */
      readonly image: string;
      readonly alt: string;
      readonly view: View;
    }
  | {
      readonly painted: false;
      readonly type: "image/svg+xml";
      readonly svg: string;
      readonly alt: string;
      readonly view: View;
      readonly why: Unpainted;
    }
  | {
      readonly painted: false;
      readonly type: "image/svg+xml";
      readonly svg: string;
      readonly alt: string;
      readonly why: "dark";
    };

/** `invalid`: not answers of one visitor; `nothing`: no place to show; `superseded`: a newer one came. */
export type PaintingResult = Shown | "invalid" | "nothing" | "superseded";
export type StripResult =
  | { readonly panels: readonly Shown[] }
  | "invalid"
  | "nothing"
  | "superseded";

export interface Paintings {
  paint(
    holder: PassHolder,
    body: {
      readonly answer: unknown;
      readonly before?: unknown;
      readonly seen?: unknown;
      readonly asked: unknown;
    },
    signal: AbortSignal,
  ): Promise<PaintingResult>;
  strip(
    holder: PassHolder,
    body: { readonly panels: unknown; readonly before?: unknown },
    signal: AbortSignal,
  ): Promise<StripResult>;
}

export interface PaintingsDeps {
  readonly desk: Pick<Desk, "make" | "read" | "makers" | "countPainting">;
  readonly look: Look | undefined;
  readonly shelf: PaintingShelf;
  readonly deadlineMs?: number;
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const marked = (bytes: Uint8Array) => Buffer.from(bytes).includes(AI_MARK, 0, "latin1");

/** Something of the visitor's changed since the answer before, or the game says it did. */
function changed(view: View, answer: PrivateGameAnswer): boolean {
  if ((answer.changes?.length ?? 0) > 0) return true;
  const since = view.since;
  if (since === undefined) return true;
  return (
    since.from !== undefined ||
    since.light !== undefined ||
    since.relit.length > 0 ||
    since.gone.length > 0 ||
    since.left.length > 0 ||
    [...view.things, ...view.carried, ...view.people].some((entry) => entry.new)
  );
}

export function createPaintings(deps: PaintingsDeps): Paintings {
  const { desk, look, shelf } = deps;
  const deadlineMs = deps.deadlineMs ?? PAINT_DEADLINE_MS;
  // A painting for another style is another painting: the style and every piece name the look.
  const lookDigest = sha256(
    JSON.stringify([
      look?.style ?? null,
      [...(look?.pieces.values() ?? [])].map((piece) => [piece.key, sha256(piece.bytes)]),
    ]),
  );
  // The reader must read the desk's own board, drawn by code where the truth is known, before any
  // painting. The board is fixed, so no caller's facts can make it misread.
  let qualified = false;
  let misread = false;
  // One painting, and one strip, under way per visitor: a newer request drops the older.
  const working = new Map<string, AbortController>();

  const drawn = (view: View, why: Unpainted): Shown => ({
    painted: false,
    type: "image/svg+xml",
    svg: draw(view, look),
    alt: altText(view),
    view,
    why,
  });
  const dark: Shown = {
    painted: false,
    type: "image/svg+xml",
    svg: DARK_SVG,
    alt: DARK_ALT,
    why: "dark",
  };

  async function moment(
    holder: PassHolder,
    answer: PrivateGameAnswer,
    view: View,
    signal: AbortSignal,
  ): Promise<Shown> {
    if (view.light === "dark") return dark;
    let facts: Facts;
    try {
      facts = factsOf(view, answer);
    } catch {
      return drawn(view, "failed");
    }
    const models = desk.makers();
    if (models === undefined) return drawn(view, "off");
    const name = sha256(
      JSON.stringify([
        holder.world,
        holder.holder,
        answer.gameId,
        answer.guestId,
        answer.turn,
        facts,
        lookDigest,
      ]),
    );
    const stored = await shelf.read(name).catch(() => undefined);
    if (stored !== undefined) return painted(stored, view);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
    const count = (passed: boolean) => desk.countPainting(holder.world, models.painter, passed);
    // Not counted: no call went out (off, budget), or the visitor moved on.
    const failed = (answer: Making<unknown>): Shown => {
      if (answer.ok) throw new Error("not a failure");
      if (answer.error === "off" || answer.error === "budget") return drawn(view, answer.error);
      if (signal.aborted) return drawn(view, "timeout");
      count(false);
      return drawn(view, deadline.aborted ? "timeout" : "failed");
    };
    if (!qualified) {
      if (misread) return drawn(view, "unqualified");
      const board = await desk.read(readRequest(await factBoard()), { signal: deadline });
      if (!board.ok) return failed(board);
      if (compare(BOARD_FACTS, board.value) !== "match") {
        misread = true;
        count(false);
        return drawn(view, "unqualified");
      }
      qualified = true;
    }
    const made = await desk.make(await paintRequest(view, facts, look), { signal: deadline });
    if (!made.ok) return failed(made);
    if (!marked(made.value.bytes)) {
      count(false);
      return drawn(view, "unmarked");
    }
    const reading = await desk.read(readRequest(made.value), { signal: deadline });
    if (!reading.ok) return failed(reading);
    const verdict = compare(facts, reading.value);
    if (verdict !== "match") {
      count(false);
      return drawn(view, verdict);
    }
    count(true);
    // A painting that passed is sent even if the shelf is down; it is painted again next time.
    await shelf.put(name, made.value).catch(() => undefined);
    return painted(made.value, view);
  }

  function painted(media: MadeMedia, view: View): Shown {
    return {
      painted: true,
      madeBy: "ai",
      type: media.mediaType,
      image: Buffer.from(media.bytes).toString("base64"),
      alt: `${AI_LABEL} ${altText(view)}`,
      view,
    };
  }

  async function alone<T>(
    key: string,
    signal: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | "superseded"> {
    working.get(key)?.abort();
    const mine = new AbortController();
    working.set(key, mine);
    try {
      const result = await work(AbortSignal.any([signal, mine.signal]));
      return mine.signal.aborted ? "superseded" : result;
    } finally {
      if (working.get(key) === mine) working.delete(key);
    }
  }

  return {
    async paint(holder, body, signal) {
      let answer: PrivateGameAnswer;
      let view: View | undefined;
      try {
        if (body.asked !== "look" && body.asked !== "return") return "invalid";
        answer = decodeAnswer(body.answer);
        view = buildView(
          answer,
          body.before === undefined ? undefined : decodeAnswer(body.before),
          decodeSeen(body.seen),
        );
      } catch {
        return "invalid";
      }
      if (view === undefined) return "nothing";
      const shown = view;
      return alone(JSON.stringify([holder.world, holder.holder]), signal, (mine) =>
        body.asked === "return" && shown.light !== "dark" && !changed(shown, answer)
          ? Promise.resolve(drawn(shown, "unchanged"))
          : moment(holder, answer, shown, mine),
      );
    },

    async strip(holder, body, signal) {
      const moments: { answer: PrivateGameAnswer; view: View }[] = [];
      try {
        if (
          !Array.isArray(body.panels) ||
          body.panels.length < 1 ||
          body.panels.length > MAX_PANELS
        )
          return "invalid";
        let last = body.before === undefined ? undefined : decodeAnswer(body.before);
        for (const panel of body.panels) {
          const answer = decodeAnswer(panel);
          // Only this visitor's own answers, in the order the game gave them: a true account.
          if (
            last !== undefined &&
            (last.gameId !== answer.gameId ||
              last.guestId !== answer.guestId ||
              last.turn >= answer.turn)
          )
            return "invalid";
          const view = buildView(answer, last);
          if (view === undefined) return "nothing";
          moments.push({ answer, view });
          last = answer;
        }
      } catch {
        return "invalid";
      }
      return alone(JSON.stringify([holder.world, holder.holder, "strip"]), signal, async (mine) => {
        const panels: Shown[] = [];
        for (const { answer, view } of moments)
          panels.push(await moment(holder, answer, view, mine));
        return { panels };
      });
    },
  };
}
