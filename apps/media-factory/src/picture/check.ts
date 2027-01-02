// How every AI-made picture is made and checked, a painting and a Why strip alike: the reader proves
// itself on a board drawn by code, the painter paints, the file must carry the AI mark, a second
// model reads it back and code compares the reading with what was asked. One that passed is kept and
// returned when it is asked for again. Every call goes through the factory's making, so it spends from
// the owner's one budget.
import { createHash } from "node:crypto";
import { pictureDigest } from "../../../../infra/media-factory.js";
import type { MakingJobs } from "../making.js";
import type { MadeMedia, MakeRequest, Making, PaintingShelf, ReadRequest } from "../ports.js";
import type { Look } from "./look.js";
import type { Verdict } from "./paint.js";

/** Decision: one image call and its readings take well under this; a look is a pause in play. */
export const PAINT_DEADLINE_MS = 90_000;
/** The first words of every AI-made picture's alt text. */
export const AI_LABEL = "Made by AI.";
// Assetgrove's AI mark: the IPTC digital source type of a picture a model made.
const AI_MARK = "trainedAlgorithmicMedia";

/** Why no AI-made picture came. */
export type Unmade =
  | "off"
  | "budget"
  | "unqualified"
  | "failed"
  | "unmarked"
  | "mismatch"
  | "cant-tell"
  | "timeout";

export type Checked =
  | { readonly ok: true; readonly media: MadeMedia }
  | { readonly ok: false; readonly why: Unmade };

/** One picture to make: what is asked of the painter, how it is read and what passes. */
export interface CheckJob<Form> {
  request(): Promise<MakeRequest>;
  reading(media: MadeMedia): ReadRequest<Form> | Promise<ReadRequest<Form>>;
  verdict(form: Form | null): Verdict;
}

export interface CheckDeps<Form> {
  readonly factory: Pick<MakingJobs, "make" | "read" | "makers" | "countPainting">;
  readonly shelf: PaintingShelf;
  readonly deadlineMs?: number;
  /** The reading of the factory's own board, fixed, so no caller's facts can make it misread. */
  readonly qualification?: { model: string | undefined };
  board(): Promise<ReadRequest<Form>>;
  readsBoard(form: Form | null): boolean;
}

export const sha256 = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
const marked = (bytes: Uint8Array) => Buffer.from(bytes).includes(AI_MARK, 0, "latin1");

/** The look a picture is made in: another style or another piece is another picture. */
export function digestOf(look: Look | undefined): string {
  // parseLook orders picture pieces by key.
  return pictureDigest(
    look,
    [...(look?.pieces.values() ?? [])].map((piece) => [piece.key, sha256(piece.bytes)]),
  );
}

/** Makes and checks the picture kept under `name`, or returns the one already kept there. */
export function createCheck<Form>(deps: CheckDeps<Form>) {
  const { factory, shelf } = deps;
  const deadlineMs = deps.deadlineMs ?? PAINT_DEADLINE_MS;
  // The reader must read the board, where the truth is known, before any picture is painted.
  let qualified = false;
  let misread = false;

  return async (
    world: string,
    name: string,
    job: CheckJob<Form>,
    signal: AbortSignal,
  ): Promise<Checked> => {
    const no = (why: Unmade): Checked => ({ ok: false, why });
    const models = factory.makers();
    if (!models?.painter || !models.reader) return no("off");
    const stored = await shelf.read(name).catch(() => undefined);
    if (stored !== undefined) return { ok: true, media: stored };
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
    const painter = models.painter;
    const count = (passed: boolean) => factory.countPainting(world, painter, passed);
    // Not counted: no call went out (off, budget), or the visitor moved on.
    const failed = (answer: Extract<Making<unknown>, { ok: false }>): Checked => {
      if (answer.error === "off" || answer.error === "budget") return no(answer.error);
      if (signal.aborted) return no("timeout");
      count(false);
      return no(deadline.aborted ? "timeout" : "failed");
    };
    if (!qualified && deps.qualification?.model !== models.reader) {
      if (misread) return no("unqualified");
      const board = await factory.read(await deps.board(), { signal: deadline });
      if (!board.ok) return failed(board);
      if (!deps.readsBoard(board.value)) {
        misread = true;
        count(false);
        return no("unqualified");
      }
      qualified = true;
      if (deps.qualification) deps.qualification.model = models.reader;
    }
    const made = await factory.make(await job.request(), { signal: deadline });
    if (!made.ok) return failed(made);
    if (!marked(made.value.bytes)) {
      count(false);
      return no("unmarked");
    }
    let request: ReadRequest<Form>;
    try {
      request = await job.reading(made.value);
    } catch {
      count(false);
      return no("failed");
    }
    const reading = await factory.read(request, { signal: deadline });
    if (!reading.ok) return failed(reading);
    const verdict = job.verdict(reading.value);
    if (verdict !== "match") {
      count(false);
      return no(verdict);
    }
    count(true);
    // A picture that passed is sent even if the shelf is down; it is painted again next time.
    await shelf.put(name, made.value).catch(() => undefined);
    return { ok: true, media: made.value };
  };
}

/** One piece of work under way per key: a newer one drops the older, which is `superseded`. */
export function oneAtATime() {
  const working = new Map<string, AbortController>();
  return async <T>(
    key: string,
    signal: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | "superseded"> => {
    working.get(key)?.abort();
    const mine = new AbortController();
    working.set(key, mine);
    try {
      const result = await work(AbortSignal.any([signal, mine.signal]));
      return mine.signal.aborted ? "superseded" : result;
    } finally {
      if (working.get(key) === mine) working.delete(key);
    }
  };
}
