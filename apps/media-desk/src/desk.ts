// The desk: holds a sent file in memory, checks it in a fixed order, cleans it, writes its words and
// keeps it. No dependency or option turns off holding, a connected matcher, the refusals or the cleaning.

import { createHash, randomUUID } from "node:crypto";
import { noKnownImageMatcher } from "./adapters/none.js";
import {
  ANSWER_MS,
  type DeskAnswer,
  type DeskAnswers,
  type DeskAnswerView,
  memoryAnswers,
} from "./answers.js";
import type { AuthoredFile, AuthoredFiles } from "./authored.js";
import {
  blurBoxes,
  CleanError,
  cleanPhoto,
  cleanSound,
  EditedError,
  type SniffedType,
  sniffType,
} from "./clean.js";
import { type FilterStatus, filterPhoto, filterTranscript } from "./filters.js";
import { emptyLedgerState } from "./ledger.js";
import type {
  Appeal,
  CallSize,
  CostCeiling,
  Describer,
  DeskCounts,
  ImageClassifier,
  Judge,
  Keeper,
  KeptFile,
  KnownImageMatcher,
  Ledger,
  LineCheck,
  MadeMedia,
  MakeAnswer,
  MakeKind,
  MakeRequest,
  Maker,
  Making,
  MediaKeep,
  MediaKind,
  PaintingCount,
  ReadRequest,
  ShadowDecider,
  SpeechLine,
  SpokenLine,
  Transcriber,
  TranscriptTimes,
} from "./ports.js";
import { type Refusal, type RefusalCategory, refusal } from "./refusals.js";
import type { TellWorld } from "./tell.js";
import { type IntakeRequest, type TicketBook, TicketError } from "./tickets.js";
import { photoWords, screenText, soundWords } from "./words.js";

/**
 * The id of the item an intake request gives, as a UUID (version 8): a request is used once, so it
 * gives at most one. The world and sender are part of it, so no other world's request names it, and
 * the request's random `jti` keeps it past guessing. Being worked out and not drawn, it can be found
 * again from the request for as long as the file is kept.
 */
function itemOf(upload: {
  readonly world: string;
  readonly sender: string;
  /** The intake request's `jti`. */
  readonly upload: string;
}): string {
  const hash = createHash("sha256")
    .update(JSON.stringify([upload.world, upload.sender, upload.upload]))
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x80;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.toString("hex", 0, 16);
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/u, "$1-$2-$3-$4-");
}

/** A face or plate an open world can blur: four finite numbers, a real size, part in the picture. */
export function placeable(box: { left: number; top: number; width: number; height: number }) {
  const { left, top, width, height } = box;
  return (
    [left, top, width, height].every(Number.isFinite) &&
    width > 0 &&
    height > 0 &&
    left < 1 &&
    top < 1 &&
    left + width > 0 &&
    top + height > 0
  );
}

/** Decision: an iPhone 48 MP HEIC is under 25 MB, a 5-minute voice memo under 10 MB. */
export const MAX_BYTES: Readonly<Record<MediaKind, number>> = {
  photo: 25 * 1024 * 1024,
  sound: 10 * 1024 * 1024,
};
const ACCEPTED_TYPES: Readonly<Record<MediaKind, readonly SniffedType[]>> = {
  photo: ["heic", "jpeg", "png", "webp"],
  sound: ["m4a"],
};
/** An owner reviews appeals by hand, so a longer list is never read. */
const MAX_APPEALS = 1000;
const COMPARED_AT_ONCE = 10;

export interface DeskDeps {
  readonly tickets: TicketBook;
  readonly matcher: KnownImageMatcher;
  readonly allowUnmatchedPhotos?: boolean;
  readonly classifier: ImageClassifier;
  readonly describer: Describer;
  readonly transcriber: Transcriber;
  readonly decider: Judge;
  readonly keeper: Keeper;
  readonly ledger: Ledger;
  /** Making pictures and sound; absent, making is off and the maker's library is never loaded. */
  readonly maker?: Maker;
  /**
   * The owner's budget. While it is finite, each paid call first reserves the most its adapter
   * says it can cost, and an adapter that states no maximum is never called.
   */
  readonly budgetMicrousd: number;
  readonly now?: () => number;
  readonly deadlineMs?: number;
  readonly maxHeld?: number;
  /** The first wait between tries at erasing a copy the desk must not keep; it doubles to 30 s. */
  readonly eraseRetryMs?: number;
  /** How often the holding place is swept; the deadline by default. 0: only at start and on call. */
  readonly sweepEveryMs?: number;
  /** Where the desk's answers are kept for the world; memory by default. */
  readonly answers?: DeskAnswers;
  /** Tells a world an item is gone; absent, no world is told and each finds out by comparing. */
  readonly tellWorld?: TellWorld;
  /** The files of the world's author; absent, there are none. */
  readonly authored?: AuthoredFiles;
}

export interface Passed {
  readonly status: "passed";
  readonly item: string;
  readonly kind: MediaKind;
  /** `file`: the desk keeps the clean copy; `words`: it kept nothing and erased every copy. */
  readonly keep: MediaKeep;
  readonly words: string;
  readonly receipt: string;
}
export type IntakeResult = Passed | Refusal;
export type AppealView = Pick<Appeal, "id" | "status">;
export type OwnerCounts = DeskCounts & {
  readonly spentMicrousd: number;
  readonly budgetMicrousd: number;
  /** Paintings that passed their check and that failed it, per world and painter model. */
  readonly paintings: readonly PaintingCount[];
};
/** The holder of a world's media pass that allows the kind asked for. */
export interface PassHolder {
  readonly world: string;
  readonly holder: string;
}

/**
 * A verified ticket's place at the desk: opaque, single-use, and holding one of the desk's slots
 * from `admit` until `check` or `release`. Its signal aborts when the deadline passes.
 */
export interface Admission {
  readonly kind: MediaKind;
  readonly signal: AbortSignal;
}

export interface Desk {
  intake(ticketToken: string, bytes: Uint8Array): Promise<IntakeResult>;
  /** Verifies the world's request and reserves a slot, so a caller knows the kind's cap before reading. */
  admit(ticketToken: string): Promise<Admission | Refusal>;
  /** Uses the admission once. `"too-large"`: the caller stopped reading at the kind's cap. */
  check(admission: Admission, body: Uint8Array | "too-large"): Promise<IntakeResult>;
  /** Gives back an admission whose file never arrived (a disconnect); a used one is unchanged. */
  release(admission: Admission): void;
  appeal(appealToken: string): Promise<AppealView | undefined>;
  appealStatus(id: string, appealToken: string): Promise<AppealView | undefined>;
  listAppeals(): readonly Appeal[];
  decideAppeal(id: string, decision: "upheld" | "overturned"): Promise<AppealView | undefined>;
  counts(): OwnerCounts;
  /** Files held in memory right now. */
  heldCount(): number;
  /** Resolves once the store has confirmed every erasure, and every finished or corrected answer, the desk started. */
  settled(): Promise<void>;
  /**
   * Lists the store's holding place and erases every item no check is working on that is older
   * than the deadline. Runs when the desk starts and on a timer; a write that lands late, whether
   * or not it ever answered, is found by the next sweep.
   */
  sweep(): Promise<void>;
  /**
   * Hands the ledger over: refuses new admissions and checks, stops the sweep timer and the save
   * loop's retries, waits for every check under way (its finish and any correction included), the
   * save under way and every paid call to settle, then saves once more what is unsaved. Every call
   * shares one shutdown, so only one final save runs. It rejects when that save fails: the ledger
   * then lacks what this desk spent and isn't to be handed over. Once it resolves this desk writes
   * the ledger no more, so a desk started after it can own it. A save or paid call that never
   * answers keeps it pending, and the ledger isn't to be handed over until it resolves.
   */
  close(): Promise<void>;
  /**
   * A kept item's file for the world to pass to the one player its request names. `not-found`: this
   * world keeps no such item here. Undefined without a valid request, which is accepted once.
   */
  file(worldRequestToken: string): Promise<KeptFile | "not-found" | undefined>;
  /** The same for a file of the world's author, which the request names by its asset id. */
  asset(worldRequestToken: string): Promise<AuthoredFile | "not-found" | undefined>;
  erase(worldRequestToken: string): Promise<boolean>;
  /**
   * The owner deletes a kept item: every copy and its kept answer, then the world is told once.
   * `told` false: the message didn't arrive, and the world finds out when it next compares.
   * Undefined: nothing is kept under the id.
   */
  removeItem(id: string): Promise<{ readonly told: boolean } | undefined>;
  /** Storage entries scoped to the signed runtime origin. */
  inventory(
    token: string,
    limit: number,
  ): Promise<readonly { digest: string; item: string }[] | undefined>;
  /**
   * Which of `items` the desk no longer keeps, for a world comparing its own ids with the desk's;
   * undefined without a valid request. It rejects when the store can't answer for every one.
   */
  missing(
    worldRequestToken: string,
    items: readonly string[],
  ): Promise<readonly string[] | undefined>;
  /**
   * Makes a picture or a sound through the maker, after reserving its route's most from the
   * owner's budget. A reference that is a file a player sent is refused before any call. Once
   * `signal` aborts the answer is `cancelled`, and a result that lands later is zeroed and dropped.
   */
  make(request: MakeRequest, options: { readonly signal: AbortSignal }): Promise<Making<MadeMedia>>;
  /** Has the maker's reader read a picture, as `make` reserves; a failed reading is read once more. */
  read<T>(
    request: ReadRequest<T>,
    options: { readonly signal: AbortSignal },
  ): Promise<Making<T | null>>;
  /**
   * Speaks a radio play's lines through the maker in one call, after reserving the speech route's
   * most per line from the owner's budget; as `make` for cancelling. `off` without speech set.
   */
  speak(
    lines: readonly SpeechLine[],
    options: { readonly signal: AbortSignal },
  ): Promise<Making<SpokenLine[]>>;
  /** Checks one spoken line against its words, as `make` reserves. */
  checkLine(
    line: SpokenLine,
    options: { readonly signal: AbortSignal },
  ): Promise<Making<LineCheck>>;
  /** The answer to one file, for the world and sender of its intake request only. */
  answer(answerRequestToken: string): Promise<DeskAnswerView | undefined>;
  /** Whether the owner's budget is spent, for a world that asks with its signed budget request. */
  budget(worldRequestToken: string): Promise<{ readonly spent: boolean } | undefined>;
  /**
   * Whether the desk may make a kind for the holder of a world's media pass, checked before it
   * makes anything: `not-allowed` without a valid pass naming the kind, `budget-spent` once the
   * owner's budget is spent.
   */
  mayMake(
    passToken: string,
    kind: "picture" | "ambient_sound" | "comic_strip" | "voice",
  ): Promise<PassHolder | "not-allowed" | "budget-spent">;
  /** The painter and reader when making is on, and whether it speaks. */
  makers():
    | { readonly painter: string; readonly reader: string; readonly speaks: boolean }
    | undefined;
  /** Counts one painting's check for the owner, per world and painter model. */
  countPainting(world: string, model: string, passed: boolean): void;
}

/** A check said no; the desk answers with this category and, unless it can't be appealed, a token. */
class Refused extends Error {
  constructor(readonly category: RefusalCategory) {
    super(category);
  }
}

/** Refusals no person can overturn: spending stopped by the owner's budget. */
/** A filter's finding refuses with its own category; an unanswered question can't be checked. */
function filtered(status: FilterStatus): void {
  if (status === "unjudged") throw new Refused("check-failed");
  if (status !== "clear") throw new Refused(status);
}

const UNAPPEALABLE: ReadonlySet<RefusalCategory> = new Set(["budget"]);
const MAX_ERASE_RETRY_MS = 30_000;
const noop = () => undefined;

/** Rejects when the signal aborts, even if the work never settles. */
function within<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(work)
      .then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}

/** Rejects after `ms` if the work has not settled; the work itself is not stopped. */
function bounded<T>(ms: number, work: () => Promise<T>): Promise<T> {
  const timer = new AbortController();
  const timeout = setTimeout(
    () => timer.abort(new DOMException("No answer in time", "TimeoutError")),
    ms,
  );
  timeout.unref?.();
  return within(timer.signal, work).finally(() => clearTimeout(timeout));
}

async function verified<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof TicketError) return undefined;
    throw error;
  }
}

/** A check's deadline and any budget stop it met. */
interface ItemCheck {
  readonly signal: AbortSignal;
  /** A budget stop or an adapter with no stated maximum, met inside a check that hides throws. */
  stopped?: Refused;
}

interface AdmissionState {
  photoCleared?: true;
  readonly ticket: IntakeRequest;
  readonly expiry: AbortController;
  readonly timer: ReturnType<typeof setTimeout>;
  status: "waiting" | "used" | "released" | "expired";
  /** Set when the desk closed while the file was still on its way: its busy refusal is counted. */
  busy?: true;
}

export async function createDesk(deps: DeskDeps): Promise<Desk> {
  const { tickets, matcher, classifier, describer, transcriber, decider, keeper, ledger, maker } =
    deps;
  const unmatched = matcher === noKnownImageMatcher && deps.allowUnmatchedPhotos === true;
  if (unmatched) {
    console.warn(
      "Known illegal images are not matched. If you learn of one, you must report it. In the US, use NCMEC's CyberTipline (https://report.cybertip.org/).",
    );
  }
  const now = deps.now ?? Date.now;
  const deadlineMs = deps.deadlineMs ?? 60_000;
  const maxHeld = deps.maxHeld ?? 8;
  const eraseRetryMs = deps.eraseRetryMs ?? 250;
  const budgetSet = Number.isFinite(deps.budgetMicrousd);
  const answers = deps.answers ?? memoryAnswers();
  const loaded = (await ledger.load()) ?? emptyLedgerState();
  const counts = {
    held: loaded.counts.held,
    passed: loaded.counts.passed,
    matched: loaded.counts.matched,
    refused: { ...loaded.counts.refused } as Partial<Record<RefusalCategory, number>>,
  };
  let spentMicrousd = loaded.spentMicrousd;
  let reservedMicrousd = 0;
  let appeals: Appeal[] = [...loaded.appeals];
  const hold = new Map<string, Uint8Array>();
  // Admissions waiting for their file plus items being checked: never more than `maxHeld`.
  let slots = 0;
  const admissions = new WeakMap<Admission, AdmissionState>();
  // Admissions still waiting for their file: `close` refuses each as busy before its last save.
  const waiting = new Set<AdmissionState>();
  // Admissions whose ticket is still being verified: `close` lets each reach its answer first.
  const admitting = new Set<Promise<unknown>>();
  const erasing = new Map<string, Promise<void>>();
  // Ids written to the store's holding place by a check still under way; the sweep leaves them.
  const working = new Set<string>();
  // Passes the desk took back while their answer may still reach the store: what it says instead,
  // until the store says the same.
  const takenBack = new Map<string, DeskAnswer>();
  // The SHA-256 of every file a player sent, its clean copy and its kept copy: never made from.
  // The kept copies' digests are saved with the ledger, so a restart forgets none of them.
  const keptMedia = new Set<string>(loaded.playerMedia ?? []);
  const playerMedia = new Set<string>(keptMedia);
  // One count per world and painter model, updated in place.
  const paintings = new Map<string, PaintingCount>(
    (loaded.paintings ?? []).map((count) => [JSON.stringify([count.world, count.model]), count]),
  );
  const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const sentByPlayer = (bytes: Uint8Array) => void playerMedia.add(digest(bytes));
  // One loop owns saving the ledger. A change marks the ledger changed; the loop saves again while
  // it is marked. After a failed save it tries again, at once when something changed, else after a
  // growing wait that a new change ends, so a correction is kept until a save holds it. A request
  // that need not know its save finished adds nothing but the mark; one that must waits up to its
  // own deadline.
  let changed = 0;
  let savedUpTo = 0;
  let saving = false;
  let wake: (() => void) | undefined;
  // Once closed, the loop saves no more and nothing starts it again; `close` drains it.
  let closed = false;
  let loopDone: Promise<void> = Promise.resolve();
  // Paid calls not yet settled: `close` waits for their cost before its last save.
  const settling = new Set<Promise<void>>();
  // Checks under way, from the file's arrival to its finish or correction: `close` drains them.
  const checking = new Set<Promise<unknown>>();
  // Answers the store doesn't hold right yet, of passes taken back or not yet finished: `close`
  // waits for them too, since the desk that follows knows only what the store says.
  const correcting = new Set<Promise<void>>();
  /** How many corrections have finished, so a read can tell that one did while it was under way. */
  let corrections = 0;
  // Set when `close` starts: nothing new is admitted or appealed, while the checks under way drain
  // with the save loop still running for them; `closed` follows once they have.
  let closing = false;
  // The one shutdown every `close` call shares.
  let shutdown: Promise<void> | undefined;
  const waiters = new Set<{
    readonly upTo: number;
    readonly resolve: () => void;
    readonly reject: (error: unknown) => void;
  }>();

  function snapshot() {
    return {
      counts: { ...counts, refused: { ...counts.refused } },
      // A reservation not yet settled is saved as spent, so a desk that stops before a paid call
      // settles leaves that call's whole reservation on the books.
      spentMicrousd: spentMicrousd + reservedMicrousd,
      appeals: [...appeals],
      playerMedia: [...keptMedia],
      paintings: [...paintings.values()],
    };
  }

  async function saveLoop(): Promise<void> {
    let wait = eraseRetryMs;
    while (!closed && savedUpTo < changed) {
      const upTo = changed;
      try {
        await ledger.save(snapshot());
        savedUpTo = upTo;
        wait = eraseRetryMs;
        for (const waiter of waiters)
          if (waiter.upTo <= upTo) {
            waiters.delete(waiter);
            waiter.resolve();
          }
      } catch (error) {
        for (const waiter of waiters)
          if (waiter.upTo <= upTo) {
            waiters.delete(waiter);
            waiter.reject(error);
          }
        if (changed === upTo && !closed) {
          // A new change ends the wait at once.
          await new Promise<void>((resolve) => {
            wake = resolve;
            setTimeout(resolve, wait).unref?.();
          });
          wake = undefined;
          wait = Math.min(wait * 2, MAX_ERASE_RETRY_MS);
        }
      }
    }
  }

  /** Marks the ledger changed and starts the save loop if it isn't running; returns the change. */
  function markChanged(): number {
    changed += 1;
    wake?.();
    if (!saving && !closed) {
      saving = true;
      // The loop's one error handler, attached when it starts.
      loopDone = saveLoop()
        .catch(noop)
        .finally(() => {
          saving = false;
          if (savedUpTo < changed && !closed) markChanged();
        });
    }
    return changed;
  }

  /** Resolves once a save holding `change` finished; rejects if it failed or `signal` aborts. */
  function savedThrough(change: number, signal: AbortSignal): Promise<void> {
    if (savedUpTo >= change) return Promise.resolve();
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        waiters.delete(waiter);
        reject(signal.reason);
      };
      const waiter = {
        upTo: change,
        resolve: () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      waiters.add(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Saves the ledger as it is now and waits for it, at most for the deadline. */
  function persist(): Promise<void> {
    return savedThrough(markChanged(), AbortSignal.timeout(deadlineMs));
  }

  /**
   * Starts one paid call after reserving the most its adapter says it can cost. Refuses `budget`
   * when spent plus reserved plus that maximum would pass the budget, and `check-failed` when a
   * budget is set and the adapter states no maximum. The call settles to its actual cost, even
   * after the deadline; a failed call or an unknown cost keeps its whole reservation. Resolves
   * with the call's own promise, not bounded by the deadline.
   */
  function startPaid<T>(
    item: ItemCheck,
    adapter: CostCeiling,
    size: CallSize,
    work: () => Promise<T>,
    cost: (result: T) => number | null,
  ): Promise<T> {
    item.signal.throwIfAborted();
    const stated = adapter.maxCostMicrousd?.(size);
    const known = stated !== undefined && Number.isFinite(stated) && stated >= 0;
    let stop: Refused | undefined;
    if (budgetSet && !known) stop = new Refused("check-failed");
    else if (budgetSet && spentMicrousd + reservedMicrousd + (stated ?? 0) > deps.budgetMicrousd)
      stop = new Refused("budget");
    if (stop !== undefined) {
      item.stopped ??= stop;
      throw stop;
    }
    const held = known ? (stated ?? 0) : 0;
    reservedMicrousd += held;
    // With a budget set, the reservation is saved before the call goes out. A save that fails, or
    // that a later desk fenced off, sends nothing: only one desk spends against the owner's budget.
    const reserved = budgetSet ? savedThrough(markChanged(), item.signal) : Promise.resolve();
    let dispatched = false;
    const call = reserved.then(
      () => {
        dispatched = true;
        return work();
      },
      (error: unknown) => {
        const unsaved = new Refused("check-failed");
        if (!item.signal.aborted) item.stopped ??= unsaved;
        throw item.signal.aborted ? error : unsaved;
      },
    );
    const settled = call
      .then(cost, () => null)
      .catch(() => null)
      .then((actual) => {
        reservedMicrousd -= held;
        if (dispatched)
          spentMicrousd += actual === null || !Number.isFinite(actual) ? held : Math.max(0, actual);
        markChanged();
      })
      .finally(() => settling.delete(settled));
    settling.add(settled);
    return call;
  }

  function paid<T>(
    item: ItemCheck,
    adapter: CostCeiling,
    size: CallSize,
    work: () => Promise<T>,
    cost: (result: T) => number | null,
  ): Promise<T> {
    return within(item.signal, () => startPaid(item, adapter, size, work, cost));
  }

  /** The item's own adapters: every call reserves from the budget and stops at the deadline. */
  function budgeted(item: ItemCheck) {
    const judge: ShadowDecider = {
      pick: (request) =>
        paid(
          item,
          decider,
          { bytes: new TextEncoder().encode(request.state).byteLength },
          () => decider.pick(request),
          (outcome) => outcome.costMicrousd ?? outcome.reservedMicrousd ?? null,
        ),
    };
    const describe: Describer = {
      describe: (jpeg, options) =>
        paid(
          item,
          describer,
          { bytes: jpeg.byteLength },
          () => describer.describe(jpeg, options),
          (result) => result.costMicrousd,
        ),
    };
    const transcribe = (durationS: number): Transcriber => ({
      transcribe: (m4a, options) =>
        paid(
          item,
          transcriber,
          { bytes: m4a.byteLength, durationS },
          () => transcriber.transcribe(m4a, options),
          (result) => result.costMicrousd,
        ),
    });
    return { judge, describe, transcribe };
  }

  function refuse(category: RefusalCategory, appealToken?: string): Refusal {
    counts.refused[category] = (counts.refused[category] ?? 0) + 1;
    return refusal(category, appealToken);
  }

  async function refuseAfterHold(state: AdmissionState, category: RefusalCategory) {
    const { ticket } = state;
    if (UNAPPEALABLE.has(category) || (ticket.kind === "photo" && !state.photoCleared))
      return refuse(category);
    const token = await tickets.signAppeal({
      world: ticket.world,
      sender: ticket.sender,
      refusal: randomUUID(),
      category,
      mode: ticket.mode,
    });
    return refuse(category, token);
  }

  async function eraseLoop(id: string, held: boolean): Promise<void> {
    let wait = eraseRetryMs;
    for (;;) {
      try {
        // An erase that never answers is a failed try, so the loop goes on.
        await bounded(deadlineMs, () => (held ? keeper.eraseHeld(id) : keeper.erase(id)));
        return;
      } catch {
        await sleep(wait);
        wait = Math.min(wait * 2, MAX_ERASE_RETRY_MS);
      }
    }
  }

  /**
   * Erases `id` in the background and keeps trying until the store confirms it is gone; nobody
   * waits for it. A second call runs again after any erasure already under way. `held`: only
   * while it is unfinished, as the sweep erases.
   */
  function eraseUntilGone(id: string, held = false): void {
    const next = (erasing.get(id) ?? Promise.resolve()).then(() => eraseLoop(id, held));
    erasing.set(id, next);
    void next.finally(() => {
      if (erasing.get(id) === next) erasing.delete(id);
    });
  }

  /**
   * Undoes a keep the sender is not told about: erases the id now, and again once the write
   * settles, should it ever, so a write that lands after the first erasure is erased too.
   */
  function discard(id: string, writing?: Promise<unknown>): void {
    eraseUntilGone(id);
    writing?.then(
      () => eraseUntilGone(id),
      () => eraseUntilGone(id),
    );
  }

  async function keepAndReceipt(
    ticket: IntakeRequest,
    bytes: Uint8Array,
    words: string,
    signal: AbortSignal,
    times?: TranscriptTimes,
  ): Promise<Passed> {
    signal.throwIfAborted();
    // The id is known before the write, so the desk can always erase by it. The write goes to the
    // holding place; only `finalize` makes it a kept item. Under `words` nothing is written, and
    // `finalize` confirms the store holds nothing under the id before the receipt goes out.
    const id = itemOf({ world: ticket.world, sender: ticket.sender, upload: ticket.jti });
    working.add(id);
    sentByPlayer(bytes);
    const { keep } = ticket;
    // Saved by `finalize` before the item is finished, so no kept file outlives its digest.
    if (keep === "file") keptMedia.add(digest(bytes));
    const keeping =
      keep === "file"
        ? Promise.resolve().then(() =>
            keeper.keep(id, ticket.kind, bytes, { world: ticket.world, sender: ticket.sender }),
          )
        : undefined;
    try {
      if (keeping !== undefined) {
        const kept = await within(signal, () => keeping);
        if (kept.id !== id) {
          eraseUntilGone(kept.id);
          throw new Error("The store kept the file under another id");
        }
      }
      const receipt = await within(signal, () =>
        tickets.signReceipt({
          world: ticket.world,
          sender: ticket.sender,
          item: id,
          kind: ticket.kind,
          keep,
          words,
          ...(times && { times }),
        }),
      );
      return { status: "passed", item: id, kind: ticket.kind, keep, words, receipt };
    } catch (error) {
      discard(id, keeping);
      working.delete(id);
      throw error;
    }
  }

  /** Counts a match and reports it; the report keeps running past the deadline if it must. */
  function recordMatch(ticket: IntakeRequest): Promise<void> {
    counts.matched += 1;
    return Promise.resolve()
      .then(() => matcher.report({ world: ticket.world, at: new Date(now()).toISOString() }))
      .catch(noop);
  }

  async function photo(
    state: AdmissionState,
    held: Uint8Array,
    drop: () => void,
    item: ItemCheck,
  ): Promise<IntakeResult> {
    const { signal } = item;
    const options = { signal };
    const { ticket } = state;
    const { judge, describe } = budgeted(item);
    if (!unmatched) {
      // The original bytes go to the matcher before cleaning or any other adapter sees them.
      const matching = startPaid(
        item,
        matcher,
        { bytes: held.byteLength },
        () => matcher.match(held, options),
        (result) => result.costMicrousd,
      );
      let match: Awaited<typeof matching>;
      try {
        match = await within(signal, () => matching);
      } catch (error) {
        // A match that answers after the deadline is still counted and reported.
        matching.then((late) => {
          if (late.status === "match") void recordMatch(ticket).then(() => markChanged());
        }, noop);
        throw error;
      }
      if (match.status === "match") {
        drop();
        // Reporting waits at most for the deadline; the sender's answer is the same either way.
        const reporting = recordMatch(ticket);
        await within(signal, () => reporting).catch(noop);
        return refusal("not-accepted");
      }
      if (match.status !== "clear") throw new Refused("check-failed");
      state.photoCleared = true;
    }
    const clean = await within(signal, () => cleanPhoto(held));
    sentByPlayer(clean.jpeg);
    const classified = await paid(
      item,
      classifier,
      { bytes: clean.jpeg.byteLength },
      () => classifier.classify(clean.jpeg, options),
      (result) => result.costMicrousd,
    );
    const { findings } = classified;
    if (findings.sexualContent) throw new Refused("sexual-content");
    if (findings.bankCard) throw new Refused("bank-card");
    if (findings.idDocument) throw new Refused("id-document");
    if (findings.text.length > 0) {
      const screen = await within(signal, () => screenText(findings.text, judge, { signal }));
      if (item.stopped) throw item.stopped;
      if (screen.status !== "clear") throw new Refused("personal-text");
    }
    const open = ticket.mode === "open";
    if (findings.child && open) throw new Refused("child");
    const boxes = [...findings.faces, ...findings.plates];
    // An open world blurs every face and plate, so each must have a place in the picture: four
    // finite numbers, a real size, and some part inside. A box partly outside is cut to the picture.
    if (open && !boxes.every(placeable)) throw new Refused("check-failed");
    const jpeg =
      open && boxes.length > 0
        ? await within(signal, () => blurBoxes(clean.jpeg, boxes))
        : clean.jpeg;
    const words = await within(signal, () =>
      photoWords(jpeg, { describer: describe, decider: judge }, { signal }),
    );
    if (item.stopped) throw item.stopped;
    if (words.status === "refused") throw new Refused(words.category);
    // The author's filters run only once every fixed check has passed.
    filtered(await within(signal, () => filterPhoto(findings, ticket.filters, judge, { signal })));
    if (item.stopped) throw item.stopped;
    return keepAndReceipt(ticket, jpeg, words.text, signal);
  }

  async function sound(
    ticket: IntakeRequest,
    held: Uint8Array,
    item: ItemCheck,
  ): Promise<IntakeResult> {
    const { signal } = item;
    const { judge, transcribe } = budgeted(item);
    const clean = await within(signal, () => cleanSound(held));
    sentByPlayer(clean.m4a);
    const words = await within(signal, () =>
      soundWords(
        clean.m4a,
        { transcriber: transcribe(clean.durationS), decider: judge },
        { signal },
      ),
    );
    if (item.stopped) throw item.stopped;
    if (words.status === "refused") throw new Refused(words.category);
    filtered(
      await within(signal, () => filterTranscript(words.text, ticket.filters, judge, { signal })),
    );
    if (item.stopped) throw item.stopped;
    return keepAndReceipt(ticket, clean.m4a, words.text, signal, words.times);
  }

  async function run(state: AdmissionState, body: Uint8Array | "too-large"): Promise<IntakeResult> {
    const { ticket } = state;
    if (body === "too-large" || body.length > MAX_BYTES[ticket.kind]) return refuse("too-large");
    const holdId = randomUUID();
    hold.set(holdId, body);
    sentByPlayer(body);
    counts.held += 1;
    const drop = () => {
      body.fill(0);
      hold.delete(holdId);
    };
    const deadline = state.expiry.signal;
    const finished = new AbortController();
    const item: ItemCheck = {
      signal: AbortSignal.any([deadline, finished.signal]),
    };
    try {
      const type = sniffType(body);
      if (type === undefined || !ACCEPTED_TYPES[ticket.kind].includes(type))
        throw new Refused("unsupported-type");
      return ticket.kind === "photo"
        ? await photo(state, body, drop, item)
        : await sound(ticket, body, item);
    } catch (error) {
      const category: RefusalCategory =
        error instanceof Refused
          ? error.category
          : deadline.aborted
            ? "timeout"
            : error instanceof EditedError
              ? "edited"
              : error instanceof CleanError
                ? "unsupported-type"
                : "check-failed";
      return refuseAfterHold(state, category);
    } finally {
      finished.abort();
      drop();
    }
  }

  /**
   * Replaces a pass that was taken back in the store of answers, once its own write settled: a write
   * the deadline left behind can still land, with a receipt that holds the item's words. Tries until
   * the store holds the refusal alone; until then the desk answers it from memory. Each step waits
   * for the one before it to end, however slow: an erase given up on could land after the refusal
   * was kept, and lose it.
   */
  async function correctAnswer(refused: DeskAnswer, writing: Promise<void>): Promise<void> {
    await writing.catch(noop);
    for (let wait = eraseRetryMs; ; wait = Math.min(wait * 2, MAX_ERASE_RETRY_MS)) {
      try {
        await answers.erase(refused.item);
        await answers.record(refused, now() + ANSWER_MS);
        break;
      } catch {
        await sleep(wait);
      }
    }
    takenBack.delete(refused.item);
    corrections += 1;
  }

  /**
   * How the check of an item's file stands now: the one place that says so. A pass counts only once
   * its check is over, and never once taken back, also when the correction finished while the store
   * was being read: what was read may then be the very pass it replaced, so the store is read again.
   * A pass the store holds unfinished counts for no desk: its write may be one a deadline left
   * behind, and the desk that would take it back may have stopped.
   */
  async function standing(item: string): Promise<DeskAnswerView> {
    for (;;) {
      const before = corrections;
      const kept = await answers.read(item, now());
      const instead = takenBack.get(item);
      if (instead !== undefined) return instead;
      if (before !== corrections) continue;
      return kept === undefined || kept.unfinished || working.has(item)
        ? { item, status: "waiting" }
        : kept;
    }
  }

  /**
   * Makes the kept answer of a pass count for every desk on the store, trying until the store
   * confirms. Called only once the answer was kept within the deadline, so it may land late itself.
   */
  async function finishAnswer(item: string): Promise<void> {
    const until = now() + ANSWER_MS;
    for (let wait = eraseRetryMs; ; wait = Math.min(wait * 2, MAX_ERASE_RETRY_MS)) {
      try {
        return await answers.finish(item, until);
      } catch {
        await sleep(wait);
      }
    }
  }

  /** Runs what the store must still take in for an answer; `settled` and `close` wait for it. */
  function correct(work: Promise<void>): Promise<void> {
    correcting.add(work);
    void work.finally(() => correcting.delete(work));
    return work;
  }

  /**
   * Counts the pass, saves it, finishes the item and keeps the answer for the world, all within the
   * deadline: only then is it a kept item whose file can be sent, and its answer one the world can
   * read. If the save, the finish or the answer fails or the deadline passes, the receipt never
   * leaves the desk: the item is erased, the pass uncounted, and the sender refused. Once the answer
   * is kept in time the pass stands, and the store is told so; a desk that stops before that leaves
   * a pass nobody reads, never one that was refused.
   */
  async function finalize(state: AdmissionState, passed: Passed): Promise<IntakeResult> {
    const deadline = state.expiry.signal;
    counts.passed += 1;
    let finishing: Promise<void> | undefined;
    let answering: Promise<void> | undefined;
    try {
      await savedThrough(markChanged(), deadline);
      // Under `words` the item is never kept: the erase confirms, by reading the store, that
      // nothing is left under its id.
      finishing = Promise.resolve().then(() =>
        passed.keep === "file" ? keeper.finish(passed.item) : keeper.erase(passed.item),
      );
      await within(deadline, () => finishing ?? Promise.resolve());
      deadline.throwIfAborted();
      answering = keepAnswer(state.ticket, passed);
      await within(deadline, () => answering ?? Promise.resolve());
      deadline.throwIfAborted();
      const finished = correct(finishAnswer(passed.item));
      await within(deadline, () => finished).catch(noop);
      return passed;
    } catch {
      counts.passed -= 1;
      discard(passed.item, finishing);
      const category = deadline.aborted ? "timeout" : "check-failed";
      if (answering !== undefined) {
        const { reason } = refusal(category);
        const instead = { item: passed.item, status: "refused", category, reason } as const;
        takenBack.set(passed.item, instead);
        void correct(correctAnswer(instead, answering));
      }
      const refused = await refuseAfterHold(state, category);
      // The correction stays marked until a save holds it, however long the store is out.
      markChanged();
      return refused;
    } finally {
      working.delete(passed.item);
    }
  }

  function close(state: AdmissionState, status: "released" | "expired"): void {
    if (state.status !== "waiting") return;
    state.status = status;
    clearTimeout(state.timer);
    waiting.delete(state);
    slots -= 1;
  }

  /** Admits one file; `close` waits for every admission started before it. */
  function admit(ticketToken: string): Promise<Admission | Refusal> {
    const admitted = admitOne(ticketToken);
    admitting.add(admitted);
    void admitted.finally(() => admitting.delete(admitted)).catch(noop);
    return admitted;
  }

  /** Spent plus reserved has reached a budget the owner set. */
  function budgetSpent(): boolean {
    return budgetSet && spentMicrousd + reservedMicrousd >= deps.budgetMicrousd;
  }

  function admissionStop(ticket: IntakeRequest | undefined): RefusalCategory | undefined {
    if (ticket === undefined) return "ticket";
    // A closing desk starts nothing more; the sender tries again with the desk that follows it.
    if (closing || slots >= maxHeld) return "busy";
    if (ticket.kind === "photo" && !matcher.ready && !unmatched) return "photos-off";
    if (budgetSpent()) return "budget";
    return undefined;
  }

  /**
   * Keeps the answer to one file under its request, before the world is told: a request is spent
   * once read, so a world that lost the answer can learn what became of the file only from here.
   */
  async function keepAnswer(ticket: IntakeRequest, result: IntakeResult): Promise<void> {
    const item = itemOf({ world: ticket.world, sender: ticket.sender, upload: ticket.jti });
    await answers.record(
      "error" in result
        ? { item, status: "refused", category: result.category, reason: result.reason }
        : { item, status: "passed", receipt: result.receipt },
      now() + ANSWER_MS,
    );
  }

  async function admitOne(ticketToken: string): Promise<Admission | Refusal> {
    let ticket: IntakeRequest | undefined;
    let category: RefusalCategory | undefined;
    try {
      // Claiming the ticket's one use reads and writes the store: it has the deadline too, and a
      // store that fails or stalls gets the sender a plain refusal.
      ticket = await bounded(deadlineMs, () => verified(() => tickets.verifyIntake(ticketToken)));
    } catch (error) {
      category =
        error instanceof DOMException && error.name === "TimeoutError" ? "timeout" : "check-failed";
    }
    category ??= admissionStop(ticket);
    if (category !== undefined || ticket === undefined) {
      const refused = refuse(category ?? "ticket");
      markChanged();
      if (ticket !== undefined) await keepAnswer(ticket, refused);
      return refused;
    }
    slots += 1;
    // The deadline runs from admission, so a file that never finishes arriving frees its slot.
    const expiry = new AbortController();
    const admission: Admission = Object.freeze({ kind: ticket.kind, signal: expiry.signal });
    const state: AdmissionState = {
      ticket,
      expiry,
      timer: setTimeout(() => {
        expiry.abort(new DOMException("The deadline passed", "TimeoutError"));
        close(state, "expired");
      }, deadlineMs),
      status: "waiting",
    };
    state.timer.unref?.();
    admissions.set(admission, state);
    waiting.add(state);
    return admission;
  }

  /** Checks one admitted file; `close` waits for every check started before it. */
  function check(admission: Admission, body: Uint8Array | "too-large"): Promise<IntakeResult> {
    const state = admissions.get(admission);
    const checked = checkAdmitted(admission, body).then(async (result) => {
      // A pass kept its answer in `finalize`; a refusal keeps it here.
      if (state !== undefined && "error" in result) await keepAnswer(state.ticket, result);
      return result;
    });
    checking.add(checked);
    void checked.finally(() => checking.delete(checked)).catch(noop);
    return checked;
  }

  async function checkAdmitted(
    admission: Admission,
    body: Uint8Array | "too-large",
  ): Promise<IntakeResult> {
    const state = admissions.get(admission);
    try {
      if (state !== undefined && state.status === "waiting" && closing) {
        close(state, "released");
        const refused = refuse("busy");
        markChanged();
        return refused;
      }
      // Refused as busy when the desk closed, and counted then, before the last save.
      if (state?.busy === true) return refusal("busy");
      if (state === undefined || state.status !== "waiting") {
        const refused = refuse(state?.status === "expired" ? "timeout" : "ticket");
        markChanged();
        return refused;
      }
      state.status = "used";
      waiting.delete(state);
      try {
        const result = await run(state, body);
        if ("error" in result) {
          markChanged();
          return result;
        }
        return await finalize(state, result);
      } finally {
        clearTimeout(state.timer);
        slots -= 1;
      }
    } finally {
      // Every path, a refusal before any check included, leaves the sent bytes zeroed.
      if (body !== "too-large") body.fill(0);
    }
  }

  async function sweep(): Promise<void> {
    const held = await bounded(deadlineMs, () => keeper.list());
    const oldest = now() - deadlineMs;
    // An id already being erased is left to that erasure, so a stalled one gathers no queue. The
    // listing may be stale by now, so only what is still held is erased.
    for (const entry of held)
      if (!working.has(entry.id) && !erasing.has(entry.id) && entry.at < oldest)
        eraseUntilGone(entry.id, true);
    // What a write left that no listed file accounts for is found in the store itself.
    if (keeper.tidy)
      await bounded(deadlineMs, () => keeper.tidy?.(deadlineMs) ?? Promise.resolve());
  }
  const sweepEveryMs = deps.sweepEveryMs ?? deadlineMs;
  const sweeper =
    sweepEveryMs > 0 ? setInterval(() => void sweep().catch(noop), sweepEveryMs) : undefined;
  sweeper?.unref?.();
  // A desk that starts finds what an earlier one left in the holding place.
  void sweep().catch(noop);

  async function handOver(): Promise<void> {
    if (sweeper !== undefined) clearInterval(sweeper);
    closing = true;
    // Admissions and checks drain together. One still verifying its ticket answers busy, and one
    // still waiting for its file is refused as busy now, so the last save counts every refusal
    // this desk gave. A check's finish or correction changes counts and spending after its paid
    // calls, and its finish waits for the save loop, which runs on until they have drained.
    while (admitting.size > 0 || checking.size > 0 || waiting.size > 0) {
      for (const state of [...waiting]) {
        close(state, "released");
        state.busy = true;
        refuse("busy");
        markChanged();
      }
      await Promise.allSettled([...admitting, ...checking]);
    }
    while (correcting.size > 0) await Promise.all([...correcting]);
    closed = true;
    wake?.();
    await loopDone;
    while (settling.size > 0) await Promise.all([...settling]);
    if (savedUpTo >= changed) return;
    const upTo = changed;
    let failure: unknown;
    try {
      await ledger.save(snapshot());
      savedUpTo = upTo;
    } catch (error) {
      failure = error ?? new Error("The ledger save failed");
    }
    for (const waiter of waiters)
      if (waiter.upTo <= upTo) {
        waiters.delete(waiter);
        if (failure === undefined) waiter.resolve();
        else waiter.reject(failure);
      }
    // The caller must not mistake lost spending for a finished hand-over.
    if (failure !== undefined)
      throw new Error("The ledger's last save failed; it can't be handed over", {
        cause: failure,
      });
  }

  /**
   * One making call: refused before any call when making is off, the desk is closing or `media`
   * holds a file a player sent; else reserved from the budget like every paid call. `close` waits
   * for it.
   */
  function making<T>(
    call: MakeKind | "read" | "speech" | "check",
    media: readonly Uint8Array[],
    signal: AbortSignal,
    work: (maker: Maker) => Promise<MakeAnswer<T>>,
    drop: (value: T) => void,
    calls = 1,
  ): Promise<Making<T>> {
    const answered = makeOnce(call, media, signal, work, drop, calls);
    checking.add(answered);
    void answered.finally(() => checking.delete(answered)).catch(noop);
    return answered;
  }

  async function makeOnce<T>(
    call: MakeKind | "read" | "speech" | "check",
    media: readonly Uint8Array[],
    signal: AbortSignal,
    work: (maker: Maker) => Promise<MakeAnswer<T>>,
    drop: (value: T) => void,
    calls: number,
  ): Promise<Making<T>> {
    if (maker === undefined || closing) return { ok: false, error: "off", costMicrousd: 0 };
    if ((call === "speech" || call === "check") && !maker.speaks)
      return { ok: false, error: "off", costMicrousd: 0 };
    if (signal.aborted) return { ok: false, error: "cancelled", costMicrousd: 0 };
    if (media.some((bytes) => playerMedia.has(digest(bytes))))
      return { ok: false, error: "player-media", costMicrousd: 0 };
    const ceiling: CostCeiling = { maxCostMicrousd: () => maker.maxCostMicrousd(call) * calls };
    try {
      const answer = await paid(
        { signal },
        ceiling,
        { bytes: media.reduce((sum, bytes) => sum + bytes.byteLength, 0) },
        () => work(maker),
        (late) => {
          // A result that lands after the caller cancelled is never handed on or kept.
          if (signal.aborted && late.ok) drop(late.value);
          return typeof late.costMicrousd === "number" ? late.costMicrousd : null;
        },
      );
      if (!signal.aborted) return answer;
      if (answer.ok) drop(answer.value);
      return { ok: false, error: "cancelled", costMicrousd: answer.costMicrousd };
    } catch (error) {
      if (signal.aborted) return { ok: false, error: "cancelled", costMicrousd: "unknown" };
      // A budget stop, or a reservation the ledger could not save: no call went out.
      if (error instanceof Refused) return { ok: false, error: "budget", costMicrousd: 0 };
      return { ok: false, error: "provider", costMicrousd: "unknown" };
    }
  }

  function trimAppeals(): void {
    while (appeals.length > MAX_APPEALS) {
      const decided = appeals.findIndex((appeal) => appeal.status !== "open");
      appeals.splice(decided === -1 ? 0 : decided, 1);
    }
  }

  return {
    admit,
    check,
    release(admission) {
      const state = admissions.get(admission);
      if (state !== undefined) close(state, "released");
    },
    async intake(ticketToken, bytes) {
      // `admit` itself is inside the `finally`, so nothing that throws can skip clearing the bytes.
      try {
        const admitted = await admit(ticketToken);
        if ("error" in admitted) return admitted;
        return await check(admitted, bytes);
      } finally {
        bytes.fill(0);
      }
    },

    async appeal(appealToken) {
      const claims = await verified(() => tickets.verifyAppeal(appealToken));
      if (claims === undefined) return undefined;
      const existing = appeals.find((appeal) => appeal.refusal === claims.refusal);
      if (existing !== undefined) return { id: existing.id, status: existing.status };
      const appeal: Appeal = {
        id: randomUUID(),
        refusal: claims.refusal,
        world: claims.world,
        sender: claims.sender,
        category: claims.category,
        mode: claims.mode,
        at: new Date(now()).toISOString(),
        status: "open",
      };
      // A closed desk changes nothing its last save wouldn't hold.
      if (closing) throw new Error("The desk is closed");
      appeals.push(appeal);
      trimAppeals();
      await persist();
      return { id: appeal.id, status: appeal.status };
    },

    async appealStatus(id, appealToken) {
      const claims = await verified(() => tickets.verifyAppeal(appealToken));
      const appeal = appeals.find((entry) => entry.id === id);
      if (claims === undefined || appeal === undefined || appeal.refusal !== claims.refusal)
        return undefined;
      return { id: appeal.id, status: appeal.status };
    },

    listAppeals() {
      return [...appeals];
    },

    async decideAppeal(id, decision) {
      if (decision !== "upheld" && decision !== "overturned") return undefined;
      const appeal = appeals.find((entry) => entry.id === id);
      if (appeal === undefined) return undefined;
      if (closing) throw new Error("The desk is closed");
      appeals = appeals.map((entry) => (entry.id === id ? { ...entry, status: decision } : entry));
      await persist();
      return { id, status: decision };
    },

    counts() {
      return {
        held: counts.held,
        passed: counts.passed,
        matched: counts.matched,
        refused: { ...counts.refused },
        spentMicrousd,
        budgetMicrousd: deps.budgetMicrousd,
        paintings: [...paintings.values()],
      };
    },

    heldCount() {
      return hold.size;
    },

    async settled() {
      while (erasing.size > 0 || correcting.size > 0)
        await Promise.all([...erasing.values(), ...correcting]);
    },

    sweep,

    close() {
      shutdown ??= handOver();
      return shutdown;
    },

    make(request, { signal }) {
      return making(
        request.kind,
        (request.references ?? []).map((reference) => reference.bytes),
        signal,
        (chosen) => chosen.make(request, { signal }),
        (made) => made.bytes.fill(0),
      );
    },

    async read(request, { signal }) {
      const once = () =>
        making(
          "read",
          [request.picture.bytes],
          signal,
          (chosen) => chosen.read(request, { signal }),
          noop,
        );
      const first = await once();
      // A picture that fails its reading is read once more before anyone pays to paint it again.
      if (first.ok || first.error !== "output") return first;
      const second = await once();
      const costMicrousd =
        typeof first.costMicrousd === "number" && typeof second.costMicrousd === "number"
          ? first.costMicrousd + second.costMicrousd
          : "unknown";
      return { ...second, costMicrousd };
    },

    speak(lines, { signal }) {
      return making(
        "speech",
        [],
        signal,
        (chosen) => chosen.speak(lines, { signal }),
        (spoken) => {
          for (const line of spoken) line.bytes.fill(0);
        },
        lines.length,
      );
    },

    checkLine(line, { signal }) {
      return making("check", [], signal, (chosen) => chosen.checkLine(line, { signal }), noop);
    },

    async file(worldRequestToken) {
      const request = await verified(() => tickets.verifyWorldRequest(worldRequestToken, "file"));
      if (request === undefined) return undefined;
      const origin = await keeper.origin(request.item);
      if (origin === undefined || origin === "unknown" || origin.world !== request.world)
        return "not-found";
      return (await keeper.read(request.item)) ?? "not-found";
    },

    async asset(worldRequestToken) {
      const request = await verified(() => tickets.verifyWorldRequest(worldRequestToken, "asset"));
      if (request === undefined) return undefined;
      return deps.authored?.open(request.item) ?? "not-found";
    },

    async answer(answerRequestToken) {
      const request = await verified(() => tickets.verifyAnswerRequest(answerRequestToken));
      if (request === undefined) return undefined;
      // Another world's or another player's request gives another id, which has no answer.
      return standing(itemOf(request));
    },

    async erase(worldRequestToken) {
      const request = await verified(() => tickets.verifyWorldRequest(worldRequestToken, "erase"));
      if (request === undefined || working.has(request.item)) return false;
      await keeper.erase(request.item);
      // A pass's kept answer has a receipt, which holds the words.
      await answers.erase(request.item);
      return true;
    },

    async removeItem(id) {
      const origin = await keeper.origin(id);
      if (origin === undefined) return undefined;
      // The answer, whose receipt holds the words, goes while the kept entry still names the item, so a
      // failure here is tried again. What a failed erase of the file leaves, `tidy` finishes.
      await answers.erase(id);
      await keeper.erase(id);
      if (origin === "unknown" || deps.tellWorld === undefined) return { told: false };
      const token = await tickets.signGone({ ...origin, item: id });
      return { told: await deps.tellWorld(origin.world, token).catch(() => false) };
    },

    async inventory(token, limit) {
      const origin = await verified(() => tickets.verifyCompareRequest(token, true));
      if (!origin) return undefined;
      const prefix = origin + "#world-";
      const page = (await keeper.inventory?.(limit)) ?? [];
      return page.flatMap(({ world, item, sender }) => {
        const digest = world.slice(prefix.length);
        return world.startsWith(prefix) &&
          /^[0-9a-f]{64}$/u.test(digest) &&
          !/^game:[0-9a-f-]{36}:/u.test(sender)
          ? [{ digest, item }]
          : [];
      });
    },

    async missing(worldRequestToken, items) {
      const asked = await verified(async () => {
        await tickets.verifyCompareRequest(worldRequestToken);
        return true;
      });
      if (asked === undefined) return undefined;
      const missing: string[] = [];
      // A few at a time: each item is a handful of store reads.
      for (let at = 0; at < items.length; at += COMPARED_AT_ONCE) {
        const some = items.slice(at, at + COMPARED_AT_ONCE);
        const kept = await Promise.all(some.map((id) => keeper.has(id)));
        missing.push(...some.filter((_, index) => !kept[index]));
      }
      return missing;
    },

    async budget(worldRequestToken) {
      const asked = await verified(async () => {
        await tickets.verifyBudgetRequest(worldRequestToken);
        return true;
      });
      return asked === undefined ? undefined : { spent: budgetSpent() };
    },

    async mayMake(passToken, kind) {
      const pass = await verified(() => tickets.verifyPass(passToken));
      if (pass === undefined || !pass.media.includes(kind)) return "not-allowed";
      return budgetSpent() ? "budget-spent" : { world: pass.world, holder: pass.holder };
    },

    makers() {
      return maker === undefined
        ? undefined
        : { painter: maker.painter, reader: maker.reader, speaks: maker.speaks };
    },

    countPainting(world, model, passed) {
      const key = JSON.stringify([world, model]);
      const count = paintings.get(key) ?? { world, model, passed: 0, failed: 0 };
      paintings.set(key, {
        ...count,
        ...(passed ? { passed: count.passed + 1 } : { failed: count.failed + 1 }),
      });
      markChanged();
    },
  };
}
