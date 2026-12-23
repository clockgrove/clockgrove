// The desk: holds a sent file in memory, checks it in a fixed order, cleans it, writes its words and
// keeps it. No dependency or option turns off holding, matching, the refusals or the cleaning.
import { randomUUID } from "node:crypto";
import {
  blurBoxes,
  CleanError,
  cleanPhoto,
  cleanSound,
  type SniffedType,
  sniffType,
} from "./clean.js";
import { emptyLedgerState } from "./ledger.js";
import type {
  Appeal,
  Describer,
  DeskCounts,
  ImageClassifier,
  Keeper,
  KeptItem,
  KnownImageMatcher,
  Ledger,
  MediaKind,
  ShadowDecider,
  Transcriber,
} from "./ports.js";
import { type Refusal, type RefusalCategory, refusal } from "./refusals.js";
import { type TicketBook, TicketError, type UploadTicket } from "./tickets.js";
import { photoWords, screenText, soundWords } from "./words.js";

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

export interface DeskDeps {
  readonly tickets: TicketBook;
  readonly matcher: KnownImageMatcher;
  readonly classifier: ImageClassifier;
  readonly describer: Describer;
  readonly transcriber: Transcriber;
  readonly decider: ShadowDecider;
  readonly keeper: Keeper;
  readonly ledger: Ledger;
  readonly budgetMicrousd: number;
  /**
   * Reserved from the budget when an item is admitted and settled against what its calls cost, so
   * items checked at once cannot spend past the budget together.
   */
  readonly itemReserveMicrousd?: number;
  readonly now?: () => number;
  readonly deadlineMs?: number;
  readonly maxHeld?: number;
}

/**
 * Decision: a photo's four Rekognition calls, a description and two judge calls, or a 10 MB
 * recording's transcription and a judge call, each cost well under 5 US cents at list prices.
 */
export const ITEM_RESERVE_MICROUSD = 50_000;

export interface Passed {
  readonly status: "passed";
  readonly item: string;
  readonly kind: MediaKind;
  readonly words: string;
  readonly receipt: string;
}
export type IntakeResult = Passed | Refusal;
export type AppealView = Pick<Appeal, "id" | "status">;
export type OwnerCounts = DeskCounts & {
  readonly spentMicrousd: number;
  readonly budgetMicrousd: number;
};

/**
 * A verified ticket's place at the desk: opaque, single-use, and holding one of the desk's slots
 * and a budget reservation from `admit` until `check` or `release`. Its signal aborts when the
 * deadline passes before the file arrives.
 */
export interface Admission {
  readonly kind: MediaKind;
  readonly signal: AbortSignal;
}

export interface Desk {
  intake(ticketToken: string, bytes: Uint8Array): Promise<IntakeResult>;
  /** Verifies the ticket and reserves a slot, so a caller knows the kind's cap before reading. */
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
  link(
    worldRequestToken: string,
  ): Promise<{ readonly url: string; readonly expiresInS: number } | undefined>;
  erase(worldRequestToken: string): Promise<boolean>;
}

/** A check said no; the desk answers with this category and an appeal token. */
class Refused extends Error {
  constructor(readonly category: RefusalCategory) {
    super(category);
  }
}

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

async function verified<T>(work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof TicketError) return undefined;
    throw error;
  }
}

/** One admitted item's budget: its reservation, what its calls cost, and calls still running. */
interface Spending {
  readonly reserve: number;
  spent: number;
  /** A call failed after it may have been charged: the item is charged at least its reserve. */
  unknown: boolean;
  pending: number;
  finished: boolean;
  settled: boolean;
}

interface AdmissionState {
  readonly ticket: UploadTicket;
  readonly spending: Spending;
  readonly expiry: AbortController;
  readonly timer: ReturnType<typeof setTimeout>;
  status: "waiting" | "used" | "released" | "expired";
}

export async function createDesk(deps: DeskDeps): Promise<Desk> {
  const { tickets, matcher, classifier, describer, transcriber, decider, keeper, ledger } = deps;
  const now = deps.now ?? Date.now;
  const deadlineMs = deps.deadlineMs ?? 60_000;
  const maxHeld = deps.maxHeld ?? 8;
  const itemReserve = deps.itemReserveMicrousd ?? ITEM_RESERVE_MICROUSD;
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
  let saving: Promise<void> = Promise.resolve();

  function persist(): Promise<void> {
    const state = {
      counts: { ...counts, refused: { ...counts.refused } },
      spentMicrousd,
      appeals: [...appeals],
    };
    const next = saving.then(() => ledger.save(state));
    saving = next.catch(() => undefined);
    return next;
  }

  function charge(spending: Spending, cost: number | null): void {
    if (cost === null) spending.unknown = true;
    else if (cost > 0) {
      spending.spent += cost;
      spentMicrousd += cost;
    }
  }

  /** Gives the reservation back once the item is done and no paid call of it is still running. */
  function settle(spending: Spending): void {
    if (spending.settled || !spending.finished || spending.pending > 0) return;
    spending.settled = true;
    reservedMicrousd -= spending.reserve;
    if (spending.unknown) spentMicrousd += Math.max(0, spending.reserve - spending.spent);
    void persist().catch(() => undefined);
  }

  /**
   * Starts one paid call. Its cost is counted when it settles, even after the deadline; a failure
   * counts as unknown. Resolves with the call's own promise, not bounded by the deadline.
   */
  function track<T>(
    spending: Spending,
    work: () => Promise<T>,
    cost?: (result: T) => number,
  ): Promise<T> {
    spending.pending += 1;
    const call = Promise.resolve().then(work);
    call
      .then(
        (result) => {
          if (cost) charge(spending, cost(result));
        },
        () => {
          if (cost) charge(spending, null);
        },
      )
      .finally(() => {
        spending.pending -= 1;
        settle(spending);
      });
    return call;
  }

  function paid<T>(
    spending: Spending,
    signal: AbortSignal,
    work: () => Promise<T>,
    cost?: (result: T) => number,
  ): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason);
    return within(signal, () => track(spending, work, cost));
  }

  function refuse(category: RefusalCategory, appealToken?: string): Refusal {
    counts.refused[category] = (counts.refused[category] ?? 0) + 1;
    return refusal(category, appealToken);
  }

  async function refuseWithAppeal(ticket: UploadTicket, category: RefusalCategory) {
    const token = await tickets.signAppeal({
      world: ticket.world,
      sender: ticket.sender,
      refusal: randomUUID(),
      category,
      mode: ticket.mode,
    });
    return refuse(category, token);
  }

  async function eraseQuietly(id: string): Promise<void> {
    try {
      await keeper.erase(id);
    } catch {
      await keeper.erase(id).catch(() => undefined);
    }
  }

  async function keepAndReceipt(
    ticket: UploadTicket,
    bytes: Uint8Array,
    words: string,
    signal: AbortSignal,
  ): Promise<Passed> {
    signal.throwIfAborted();
    const keeping = Promise.resolve().then(() => keeper.keep(ticket.kind, bytes));
    let kept: KeptItem;
    try {
      kept = await within(signal, () => keeping);
    } catch (error) {
      // The sender is told nothing was kept, so a write that lands after the deadline is erased.
      keeping.then(
        (late) => eraseQuietly(late.id),
        () => undefined,
      );
      throw error;
    }
    try {
      const receipt = await within(signal, () =>
        tickets.signReceipt({
          world: ticket.world,
          sender: ticket.sender,
          item: kept.id,
          kind: ticket.kind,
          words,
        }),
      );
      return { status: "passed", item: kept.id, kind: ticket.kind, words, receipt };
    } catch (error) {
      await eraseQuietly(kept.id);
      throw error;
    }
  }

  /** Counts a match and reports it; the report keeps running past the deadline if it must. */
  function recordMatch(ticket: UploadTicket): Promise<void> {
    counts.matched += 1;
    return Promise.resolve()
      .then(() => matcher.report({ world: ticket.world, at: new Date(now()).toISOString() }))
      .catch(() => undefined);
  }

  async function photo(
    ticket: UploadTicket,
    held: Uint8Array,
    drop: () => void,
    spending: Spending,
    signal: AbortSignal,
  ): Promise<IntakeResult> {
    const options = { signal };
    // The original bytes go to the matcher before cleaning or any other adapter sees them.
    const matching = track(
      spending,
      () => matcher.match(held, options),
      (result) => result.costMicrousd,
    );
    let match: Awaited<typeof matching>;
    try {
      match = await within(signal, () => matching);
    } catch (error) {
      // A match that answers after the deadline is still counted and reported.
      matching.then(
        (late) => {
          if (late.status === "match")
            void recordMatch(ticket).then(() => persist().catch(() => undefined));
        },
        () => undefined,
      );
      throw error;
    }
    if (match.status === "match") {
      drop();
      // Reporting waits at most for the deadline; the sender's answer is the same either way.
      const reporting = recordMatch(ticket);
      await within(signal, () => reporting).catch(() => undefined);
      return refusal("not-accepted");
    }
    const clean = await within(signal, () => cleanPhoto(held));
    const classified = await paid(
      spending,
      signal,
      () => classifier.classify(clean.jpeg, options),
      (result) => result.costMicrousd,
    );
    const { findings } = classified;
    if (findings.sexualContent) throw new Refused("sexual-content");
    if (findings.bankCard) throw new Refused("bank-card");
    if (findings.idDocument) throw new Refused("id-document");
    const account = (cost: number | null) => charge(spending, cost);
    if (findings.text.length > 0) {
      const screen = await paid(spending, signal, () =>
        screenText(findings.text, decider, { signal, account }),
      );
      if (screen.status !== "clear") throw new Refused("personal-text");
    }
    const open = ticket.mode === "open";
    if (findings.child && open) throw new Refused("child");
    const boxes = [...findings.faces, ...findings.plates];
    // A face or plate found with no usable region can't be blurred, so an open world refuses it.
    if (open && boxes.some((box) => !(box.width > 0 && box.height > 0)))
      throw new Refused("check-failed");
    const jpeg =
      open && boxes.length > 0
        ? await within(signal, () => blurBoxes(clean.jpeg, boxes))
        : clean.jpeg;
    const words = await paid(spending, signal, () =>
      photoWords(jpeg, { describer, decider }, { signal, account }),
    );
    if (words.status === "refused") throw new Refused(words.category);
    return keepAndReceipt(ticket, jpeg, words.text, signal);
  }

  async function sound(
    ticket: UploadTicket,
    held: Uint8Array,
    spending: Spending,
    signal: AbortSignal,
  ): Promise<IntakeResult> {
    const clean = await within(signal, () => cleanSound(held));
    const account = (cost: number | null) => charge(spending, cost);
    const words = await paid(spending, signal, () =>
      soundWords(clean.m4a, { transcriber, decider }, { signal, account }),
    );
    if (words.status === "refused") throw new Refused(words.category);
    return keepAndReceipt(ticket, clean.m4a, words.text, signal);
  }

  async function run(state: AdmissionState, body: Uint8Array | "too-large"): Promise<IntakeResult> {
    const { ticket, spending } = state;
    if (body === "too-large" || body.length > MAX_BYTES[ticket.kind]) return refuse("too-large");
    const holdId = randomUUID();
    hold.set(holdId, body);
    counts.held += 1;
    const drop = () => {
      body.fill(0);
      hold.delete(holdId);
    };
    const deadline = state.expiry.signal;
    const finished = new AbortController();
    const signal = AbortSignal.any([deadline, finished.signal]);
    try {
      const type = sniffType(body);
      if (type === undefined || !ACCEPTED_TYPES[ticket.kind].includes(type))
        throw new Refused("unsupported-type");
      const result =
        ticket.kind === "photo"
          ? await photo(ticket, body, drop, spending, signal)
          : await sound(ticket, body, spending, signal);
      if (!("error" in result)) counts.passed += 1;
      return result;
    } catch (error) {
      const category: RefusalCategory =
        error instanceof Refused
          ? error.category
          : deadline.aborted
            ? "timeout"
            : error instanceof CleanError
              ? "unsupported-type"
              : "check-failed";
      return refuseWithAppeal(ticket, category);
    } finally {
      finished.abort();
      drop();
    }
  }

  function close(state: AdmissionState, status: "used" | "released" | "expired"): void {
    if (state.status !== "waiting") return;
    state.status = status;
    if (status !== "used") {
      clearTimeout(state.timer);
      slots -= 1;
      state.spending.finished = true;
      settle(state.spending);
    }
  }

  async function admit(ticketToken: string): Promise<Admission | Refusal> {
    const ticket = await verified(() => tickets.verifyUpload(ticketToken));
    let refused: Refusal | undefined;
    if (ticket === undefined) refused = refuse("ticket");
    else if (slots >= maxHeld) refused = refuse("busy");
    else if (ticket.kind === "photo" && !matcher.ready) refused = refuse("photos-off");
    else if (spentMicrousd + reservedMicrousd + itemReserve > deps.budgetMicrousd)
      refused = refuse("budget");
    if (refused !== undefined || ticket === undefined) {
      await persist();
      return refused ?? refuse("ticket");
    }
    slots += 1;
    reservedMicrousd += itemReserve;
    // The deadline runs from admission, so a file that never finishes arriving frees its slot.
    const expiry = new AbortController();
    const admission: Admission = Object.freeze({ kind: ticket.kind, signal: expiry.signal });
    const state: AdmissionState = {
      ticket,
      spending: {
        reserve: itemReserve,
        spent: 0,
        unknown: false,
        pending: 0,
        finished: false,
        settled: false,
      },
      expiry,
      timer: setTimeout(() => {
        expiry.abort(new DOMException("The deadline passed", "TimeoutError"));
        close(state, "expired");
      }, deadlineMs),
      status: "waiting",
    };
    state.timer.unref?.();
    admissions.set(admission, state);
    return admission;
  }

  async function check(
    admission: Admission,
    body: Uint8Array | "too-large",
  ): Promise<IntakeResult> {
    const state = admissions.get(admission);
    let result: IntakeResult;
    try {
      if (state === undefined || state.status !== "waiting") {
        result = refuse(state?.status === "expired" ? "timeout" : "ticket");
      } else {
        state.status = "used";
        try {
          result = await run(state, body);
        } finally {
          clearTimeout(state.timer);
          slots -= 1;
          state.spending.finished = true;
          settle(state.spending);
        }
      }
    } finally {
      // Every path, a refusal before any check included, leaves the sent bytes zeroed.
      if (body !== "too-large") body.fill(0);
    }
    try {
      await persist();
    } catch (error) {
      // The receipt never reaches the sender, so nothing stays kept.
      if (!("error" in result)) await eraseQuietly(result.item);
      throw error;
    }
    return result;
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
      const admitted = await admit(ticketToken);
      if ("error" in admitted) {
        bytes.fill(0);
        return admitted;
      }
      return check(admitted, bytes);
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
      };
    },

    heldCount() {
      return hold.size;
    },

    async link(worldRequestToken) {
      const request = await verified(() => tickets.verifyWorldRequest(worldRequestToken, "link"));
      return request === undefined ? undefined : keeper.link(request.item);
    },

    async erase(worldRequestToken) {
      const request = await verified(() => tickets.verifyWorldRequest(worldRequestToken, "erase"));
      if (request === undefined) return false;
      await keeper.erase(request.item);
      return true;
    },
  };
}
