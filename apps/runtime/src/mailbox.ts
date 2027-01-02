/**
 * A physical owner's application mailbox: one lane per SpaceDO, FIFO, but that
 * waiting clock work lets waiting acts go first (issue 1971). A Durable Object runs one event at a time but interleaves at every await, so the owner
 * serializes its physical work here. Mailbox order is admission order only; PostgreSQL assigns
 * canonical order when the journal commits. Its state is runtime state: held in memory,
 * never persisted and never world truth.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { now as clockNow } from "./clock.js";
import type { RuntimeScope } from "./types.js";

/** The bounds of one owner mailbox, read on every admission. */
export interface OwnerMailboxBounds {
  /**
   * Client entries admitted and not yet settled, the active one included. A client request beyond
   * it is refused. Clock work never takes a client slot.
   */
  readonly maxDepth: number;
  /** Milliseconds from enqueue within which a request entry must start and answer. */
  readonly requestDeadlineMs: number;
  /** The retry hint, in seconds, of every mailbox refusal. */
  readonly retryAfterSeconds: number;
}

/**
 * Decisions, measured by the Wave 3 load curves (issue 851, `pnpm run qualify:wave3:load-curves`;
 * docs/runbooks/runtime.md "Runtime budgets and load curves"), which keep them. Locally a command
 * served in 41 to 43 ms (p50), so a full mailbox of 32 drains in about 1.5 s.
 * - `requestDeadlineMs` 30 s, decision: the same 30 s as one kernel call's idle bound
 *   (`WORLD_COMMAND_TIMEOUTS.idleInTransactionTimeoutMs` in `@clockgrove/persistence`, itself the
 *   Workers default CPU limit of one invocation). That bound covers one kernel call, not a whole
 *   entry: an entry also waits in the queue, and its statements (10 s each), lock waits (3 s each)
 *   and inline overdue steps add to it, so a slow but healthy command can outlast 30 s. Such an
 *   entry is answered `owner_mailbox_timeout` and runs on, so its caller loses only a retry.
 *   Measured: the oldest entry of a full mailbox waited 1.4 to 1.7 s.
 * - `maxDepth` 32, decision: a client command runs at most 8 overdue steps inline
 *   (`OVERDUE_DEADLINE_LIMIT`, 280 to 419 ms measured). Its catch-up ends within the 1,000 ms
 *   latency budget (`CATCH_UP_BUDGET_MS`) plus one step: the first step always runs, and a step
 *   may be slower than those before it. The steps commit, so entries behind it find less overdue
 *   work, but the depth does not bound the queue's wait when single steps are slow: where one step
 *   takes 1 s, 32 entries can spend 32 s, and the later ones are answered
 *   `owner_mailbox_timeout` while their steps still advance the world (see `requestDeadlineMs`).
 *   A deeper queue would mostly admit entries that expire waiting.
 *   Measured: a burst of 32 concurrent clients fills it unrefused; 48, the next level, is refused.
 * - `retryAfterSeconds` 1, decision: the hint `world_catching_up` already gives (`worker.ts`).
 *   Measured: a full mailbox frees about 24 entries a second.
 */
export const SPACE_MAILBOX_BOUNDS: OwnerMailboxBounds = Object.freeze({
  maxDepth: 32,
  requestDeadlineMs: 30_000,
  retryAfterSeconds: 1,
});

export type OwnerMailboxEntryKind =
  "command" | "resume" | "inspect" | "alarm" | "reconcile-alarm" | "catch-up";

/**
 * Clock work is admitted at any depth and has no deadline, since refusing it would stall the clock.
 * It lets every waiting `act` start first, and what came before that act, unless it is `inTurn`. That
 * cannot stall the clock: an act runs the work due before it and looks at the place's pace, and a place
 * that falls behind all the same slows its time and, at its slowest, takes no new act until its
 * clock's work is done (`place-pace.ts`). A read, or a command of the world's own, does neither, so
 * with no act waiting it takes its turn among clock work.
 *
 * It never takes a client slot: a 503 caused by the engine's own clock would be false back-pressure.
 * It is bounded here, not by its providers (a retried alarm or Workflow step can arrive while its
 * first delivery still waits): a request whose kind and `clockKey` match a waiting, unstarted entry
 * joins that entry and shares its answer, so each key has at most one waiting entry. The entry has read
 * nothing yet, so its one run serves every request that joined it.
 */
const CLOCK_WORK: ReadonlySet<OwnerMailboxEntryKind> = new Set([
  "alarm",
  "reconcile-alarm",
  "catch-up",
]);

/**
 * What an entry serves: a client command carries its scope, command, request and correlation IDs
 * and route epoch; resume and inspection their scope, request and correlation IDs; catch-up its
 * Workflow run; alarm work only its kind (one at a time, its scope read inside the entry).
 */
export interface OwnerMailboxRequest {
  readonly kind: OwnerMailboxEntryKind;
  readonly scope?: RuntimeScope;
  readonly commandId?: string;
  readonly requestId?: string;
  readonly correlationId?: string;
  readonly routeEpoch?: bigint;
  /**
   * Clock work only: what it serves (its kind is added). Requests with one key are interchangeable
   * while their entry waits; the alarm reads its scope inside, so its kind is its whole key.
   */
  readonly clockKey?: string;
  /** Someone's own act: it starts before waiting clock work, and its entry looks at the place's pace. */
  readonly act?: true;
  /**
   * Clock work only: it keeps its turn among client entries instead of waiting for them all. A
   * hand-over does (issue 2072): a busy place, whose acts never stop coming, must still be able to
   * move, and the acts behind it go to its new owner.
   */
  readonly inTurn?: true;
}

export interface OwnerMailboxEntry extends OwnerMailboxRequest {
  readonly enqueueOrder: number;
  readonly enqueuedAt: number;
  /** Null for clock work. */
  readonly deadlineAt: number | null;
  readonly startedAt: number | null;
}

export interface OwnerMailboxState {
  /** Every entry admitted and not yet settled, clock work included. */
  readonly depth: number;
  readonly oldestEntryAgeMs: number;
  readonly active: OwnerMailboxEntry | null;
  /** Whether the next client request is refused: client entries only, against `maxDepth`. */
  readonly admission: "open" | "full";
}

export type OwnerMailboxRefusal =
  "owner_mailbox_full" | "owner_mailbox_expired" | "owner_mailbox_timeout" | "place_overloaded";

/**
 * A request the mailbox answered without its result. Each is retryable with the same accepted bytes:
 * - `owner_mailbox_full`: refused before enqueue; nothing ran.
 * - `owner_mailbox_expired`: its deadline passed while it waited; dropped unstarted, nothing ran.
 * - `owner_mailbox_timeout`: its deadline passed after it started. It keeps its place, runs on and
 *   may commit, so this never reports failure: the exact retry returns the stored receipt.
 * - `place_overloaded`: refused before enqueue, since the place is too far behind at the slowest speed
 *   its owner allows (issue 1971); nothing ran.
 */
export class OwnerMailboxError extends Error {
  constructor(
    readonly code: OwnerMailboxRefusal,
    readonly retryAfterSeconds: number,
  ) {
    super(`owner mailbox refused: ${code}`);
    this.name = "OwnerMailboxError";
  }
}

/** What a started operation may do with the lane it holds. */
export interface OwnerMailboxLane {
  /** A `releasable` client entry's: lets the next entry start before it settles. */
  readonly release: () => void;
  /**
   * Clock work's: lets releasable client entries start while `wait` settles, those behind waiting
   * clock work included, then takes the lane back before any other entry starts and settles as
   * `wait` did. Nothing that is not releasable starts meanwhile. Any other entry keeps the lane.
   */
  readonly beside: <T>(wait: Promise<T>) => Promise<T>;
}

interface Slot {
  entry: OwnerMailboxEntry;
  /** Clock work's kind and `clockKey`; undefined for a client entry. */
  readonly clock: string | undefined;
  readonly operation: (entry: OwnerMailboxEntry, lane: OwnerMailboxLane) => Promise<unknown>;
  readonly answer: PromiseWithResolvers<unknown>;
  readonly retryAfterSeconds: number;
  /** Whether it may give up the lane before settling; any other entry starts only after those that did. */
  readonly releasable: boolean;
  answered: boolean;
  timer?: ReturnType<typeof setTimeout>;
  work?: Promise<unknown>;
}

/** Clock work standing beside the lane; `resume` is set once its wait settled and it wants it back. */
interface Aside {
  readonly slot: Slot;
  resume?: () => void;
}

export interface OwnerMailboxOptions {
  readonly bounds: () => OwnerMailboxBounds;
  /**
   * Sees every operation failure (the owner-generation reset). `abandoned` is true when the caller
   * was already answered `owner_mailbox_timeout`, so the failure reached no caller and the owner
   * must log it.
   */
  readonly failed: (error: unknown, entry: OwnerMailboxEntry, abandoned: boolean) => void;
  /** Keeps the owner alive for started work whose caller was already answered. */
  readonly retain: (work: Promise<unknown>) => void;
}

export class OwnerMailbox {
  private readonly queued: Slot[] = [];
  private active: Slot | undefined;
  /**
   * Client entries that gave up the lane before settling (issue 1968: an act stepped into its place's
   * memory waits for its batch's commit). Each keeps its client slot and its deadline until it settles.
   * Clock work that stands beside the lane is here too, until it takes the lane back.
   */
  private readonly released = new Set<Slot>();
  /** The clock work standing beside the lane (at most one), and its return once its wait settled. */
  private aside: Aside | undefined;
  private enqueued = 0;
  /** Waiting, unstarted clock work by key: at most one entry per key. */
  private readonly waitingClock = new Map<string, Slot>();

  constructor(private readonly options: OwnerMailboxOptions) {}

  /**
   * Admits after the caller's authorization; refuses a client request beyond the depth bound.
   * The operation receives its entry as it starts, with its enqueue and start times. Clock work
   * joins a waiting entry with its key instead of queueing a second. A client operation may call
   * `release` to let the next entry start before it settles; it still counts toward the depth, and
   * its deadline still answers its caller. Only a `releasable` client entry may; any other entry
   * starts once every released entry has settled, as it would have behind them in the lane. Clock
   * work may stand `beside` the lane while it waits, so client acts step between its writes.
   */
  admit<T>(
    request: OwnerMailboxRequest,
    operation: (entry: OwnerMailboxEntry, lane: OwnerMailboxLane) => Promise<T>,
    releasable = false,
  ): Promise<T> {
    const bounds = this.options.bounds();
    const key = CLOCK_WORK.has(request.kind)
      ? `${request.kind}:${request.clockKey ?? ""}`
      : undefined;
    if (key === undefined && this.clientDepth >= bounds.maxDepth)
      return Promise.reject(new OwnerMailboxError("owner_mailbox_full", bounds.retryAfterSeconds));
    const waiting = key === undefined ? undefined : this.waitingClock.get(key);
    if (waiting !== undefined) return waiting.answer.promise as Promise<T>;
    const now = clockNow();
    const slot: Slot = {
      clock: key,
      entry: {
        ...request,
        enqueueOrder: ++this.enqueued,
        enqueuedAt: now,
        deadlineAt: key === undefined ? now + bounds.requestDeadlineMs : null,
        startedAt: null,
      },
      // The preceding entry may pump this slot from its own completion callback.
      operation: AsyncLocalStorage.bind(operation),
      answer: Promise.withResolvers(),
      retryAfterSeconds: bounds.retryAfterSeconds,
      releasable: releasable && key === undefined,
      answered: false,
    };
    if (key === undefined)
      slot.timer = setTimeout(() => this.expire(slot), bounds.requestDeadlineMs);
    else this.waitingClock.set(key, slot);
    this.queued.push(slot);
    this.pump();
    return slot.answer.promise as Promise<T>;
  }

  /** Commands and reads have deadlines. Recovery alarms can wait for the current save. */
  get waitingClient(): boolean {
    return this.queued.some((slot) => slot.clock === undefined);
  }

  state(): OwnerMailboxState {
    const now = clockNow();
    // Client acts may start ahead of waiting clock work, so the oldest may stand in any place.
    const ages = [...this.released, ...(this.active ? [this.active] : []), ...this.queued].map(
      (slot) => now - slot.entry.enqueuedAt,
    );
    return {
      depth: this.depth,
      oldestEntryAgeMs: Math.max(0, ...ages),
      active: this.active?.entry ?? null,
      admission: this.clientDepth >= this.options.bounds().maxDepth ? "full" : "open",
    };
  }

  /** How long the oldest act that has not started has waited; 0 when none waits. */
  get waitingMs(): number {
    const oldest = this.queued.find(({ entry }) => entry.act);
    return oldest === undefined ? 0 : Math.max(0, clockNow() - oldest.entry.enqueuedAt);
  }

  private get depth(): number {
    return this.queued.length + this.released.size + (this.active === undefined ? 0 : 1);
  }

  private get clientDepth(): number {
    return (
      this.depth -
      this.waitingClock.size -
      (this.active?.clock === undefined ? 0 : 1) -
      (this.aside === undefined ? 0 : 1)
    );
  }

  private pump(): void {
    while (this.active === undefined) {
      const { aside } = this;
      if (aside?.resume !== undefined) {
        this.aside = undefined;
        this.released.delete(aside.slot);
        this.active = aside.slot;
        aside.resume();
        return;
      }
      // While an act waits, client entries go first, in the order they came; with none, reads and
      // clock work take turns, so no stream of reads holds up the clock. Waiting clock work cannot
      // start before the clock work aside settles, so it holds up no client entry either.
      const first =
        aside !== undefined || this.queued.some(({ entry }) => entry.act || entry.inTurn)
          ? this.queued.findIndex(
              ({ clock, entry }) => clock === undefined || (entry.inTurn && aside === undefined),
            )
          : 0;
      const slot = this.queued[first];
      if (slot === undefined || (!slot.releasable && this.released.size > 0)) return;
      this.queued.splice(first, 1);
      if (slot.clock !== undefined) this.waitingClock.delete(slot.clock);
      const { deadlineAt } = slot.entry;
      if (deadlineAt !== null && clockNow() >= deadlineAt) {
        clearTimeout(slot.timer);
        this.refuse(slot, "owner_mailbox_expired");
        continue;
      }
      this.active = slot;
      const entry = { ...slot.entry, startedAt: clockNow() };
      slot.entry = entry;
      // A later microtask, as the former promise chain; a synchronous throw becomes a rejection.
      const release = () => {
        if (this.active !== slot || !slot.releasable) return;
        this.active = undefined;
        this.released.add(slot);
        this.pump();
      };
      const beside = async <T>(wait: Promise<T>): Promise<T> => {
        if (this.active !== slot || slot.clock === undefined) return wait;
        const aside: Aside = { slot };
        this.active = undefined;
        this.aside = aside;
        this.released.add(slot);
        this.pump();
        try {
          return await wait;
        } finally {
          await new Promise<void>((resolve) => {
            aside.resume = resolve;
            this.pump();
          });
        }
      };
      const work = Promise.resolve().then(() => slot.operation(entry, { release, beside }));
      slot.work = work;
      work.then(
        (value) => this.finish(slot, () => slot.answer.resolve(value)),
        (error: unknown) => {
          const abandoned = slot.answered;
          this.finish(slot, () => slot.answer.reject(error));
          this.options.failed(error, slot.entry, abandoned);
        },
      );
    }
  }

  /** Settles the active entry and starts the next: a failed or cancelled entry strands nothing. */
  private finish(slot: Slot, answer: () => void): void {
    clearTimeout(slot.timer);
    if (this.active === slot) this.active = undefined;
    this.released.delete(slot);
    if (!slot.answered) {
      slot.answered = true;
      answer();
    }
    this.pump();
  }

  private expire(slot: Slot): void {
    const waiting = this.queued.indexOf(slot);
    if (waiting >= 0) {
      this.queued.splice(waiting, 1);
      this.refuse(slot, "owner_mailbox_expired");
    } else if ((this.active === slot || this.released.has(slot)) && slot.work !== undefined) {
      // Started: it keeps the lane (or, released, its slot) until it settles, so commit order is
      // unchanged.
      this.options.retain(slot.work);
      this.refuse(slot, "owner_mailbox_timeout");
    }
  }

  private refuse(slot: Slot, code: OwnerMailboxRefusal): void {
    if (slot.answered) return;
    slot.answered = true;
    slot.answer.reject(new OwnerMailboxError(code, slot.retryAfterSeconds));
  }
}
