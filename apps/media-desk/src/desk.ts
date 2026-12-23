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
  Costed,
  Describer,
  DeskCounts,
  ImageClassifier,
  Keeper,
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
  readonly now?: () => number;
  readonly deadlineMs?: number;
  readonly maxHeld?: number;
}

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

export interface Desk {
  intake(ticketToken: string, bytes: Uint8Array): Promise<IntakeResult>;
  /** Verifies the ticket alone, so a caller knows the kind's size cap before reading the file. */
  admit(ticketToken: string): Promise<UploadTicket | Refusal>;
  /** `"too-large"`: the caller stopped reading at the kind's cap. */
  check(ticket: UploadTicket, body: Uint8Array | "too-large"): Promise<IntakeResult>;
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

export async function createDesk(deps: DeskDeps): Promise<Desk> {
  const { tickets, matcher, classifier, describer, transcriber, decider, keeper, ledger } = deps;
  const now = deps.now ?? Date.now;
  const deadlineMs = deps.deadlineMs ?? 60_000;
  const maxHeld = deps.maxHeld ?? 8;
  const loaded = (await ledger.load()) ?? emptyLedgerState();
  const counts = {
    held: loaded.counts.held,
    passed: loaded.counts.passed,
    matched: loaded.counts.matched,
    refused: { ...loaded.counts.refused } as Partial<Record<RefusalCategory, number>>,
  };
  let spentMicrousd = loaded.spentMicrousd;
  let appeals: Appeal[] = [...loaded.appeals];
  const hold = new Map<string, Uint8Array>();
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

  function spend(cost: Costed | { readonly costMicrousd: number | null }): void {
    if (typeof cost.costMicrousd === "number" && cost.costMicrousd > 0)
      spentMicrousd += cost.costMicrousd;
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

  async function keepAndReceipt(
    ticket: UploadTicket,
    bytes: Uint8Array,
    words: string,
    signal: AbortSignal,
  ): Promise<Passed> {
    const kept = await within(signal, () => keeper.keep(ticket.kind, bytes));
    const receipt = await tickets.signReceipt({
      world: ticket.world,
      sender: ticket.sender,
      item: kept.id,
      kind: ticket.kind,
      words,
    });
    counts.passed += 1;
    return { status: "passed", item: kept.id, kind: ticket.kind, words, receipt };
  }

  async function photo(
    ticket: UploadTicket,
    held: Uint8Array,
    drop: () => void,
    signal: AbortSignal,
  ): Promise<IntakeResult> {
    const options = { signal };
    // The original bytes go to the matcher before cleaning or any other adapter sees them.
    const match = await within(signal, () => matcher.match(held, options));
    spend(match);
    if (match.status === "match") {
      drop();
      counts.matched += 1;
      try {
        await matcher.report({ world: ticket.world, at: new Date(now()).toISOString() });
      } catch {
        // The partner's reporting path failing changes nothing for the sender.
      }
      return refusal("not-accepted");
    }
    const clean = await within(signal, () => cleanPhoto(held));
    const classified = await within(signal, () => classifier.classify(clean.jpeg, options));
    spend(classified);
    const { findings } = classified;
    if (findings.sexualContent) throw new Refused("sexual-content");
    if (findings.bankCard) throw new Refused("bank-card");
    if (findings.idDocument) throw new Refused("id-document");
    if (findings.text.length > 0) {
      const screen = await within(signal, () => screenText(findings.text, decider, options));
      spend(screen);
      if (screen.status !== "clear") throw new Refused("personal-text");
    }
    const open = ticket.mode === "open";
    if (findings.child && open) throw new Refused("child");
    const boxes = [...findings.faces, ...findings.plates];
    const jpeg =
      open && boxes.length > 0
        ? await within(signal, () => blurBoxes(clean.jpeg, boxes))
        : clean.jpeg;
    const words = await within(signal, () => photoWords(jpeg, { describer, decider }, options));
    spend(words);
    if (words.status === "refused") throw new Refused("words");
    return keepAndReceipt(ticket, jpeg, words.text, signal);
  }

  async function sound(
    ticket: UploadTicket,
    held: Uint8Array,
    signal: AbortSignal,
  ): Promise<IntakeResult> {
    const clean = await within(signal, () => cleanSound(held));
    const words = await within(signal, () =>
      soundWords(clean.m4a, { transcriber, decider }, { signal }),
    );
    spend(words);
    if (words.status === "refused") throw new Refused("words");
    return keepAndReceipt(ticket, clean.m4a, words.text, signal);
  }

  async function run(ticket: UploadTicket, body: Uint8Array | "too-large"): Promise<IntakeResult> {
    if (body === "too-large" || body.length > MAX_BYTES[ticket.kind]) {
      if (body !== "too-large") body.fill(0);
      return refuse("too-large");
    }
    if (hold.size >= maxHeld) return refuse("busy");
    if (spentMicrousd >= deps.budgetMicrousd) return refuse("budget");
    if (ticket.kind === "photo" && !matcher.ready) return refuse("photos-off");
    const holdId = randomUUID();
    hold.set(holdId, body);
    counts.held += 1;
    const drop = () => {
      body.fill(0);
      hold.delete(holdId);
    };
    const deadline = AbortSignal.timeout(deadlineMs);
    const finished = new AbortController();
    const signal = AbortSignal.any([deadline, finished.signal]);
    try {
      const type = sniffType(body);
      if (type === undefined || !ACCEPTED_TYPES[ticket.kind].includes(type))
        throw new Refused("unsupported-type");
      return ticket.kind === "photo"
        ? await photo(ticket, body, drop, signal)
        : await sound(ticket, body, signal);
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

  async function admit(ticketToken: string): Promise<UploadTicket | Refusal> {
    const ticket = await verified(() => tickets.verifyUpload(ticketToken));
    if (ticket !== undefined) return ticket;
    const refused = refuse("ticket");
    await persist();
    return refused;
  }

  async function check(
    ticket: UploadTicket,
    body: Uint8Array | "too-large",
  ): Promise<IntakeResult> {
    const result = await run(ticket, body);
    await persist();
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
