import {
  CATCH_UP_SPEED_PERCENT,
  clockEarnedSimulationTime,
  clockRunsOnItsOwn,
  placeSpeedPercent,
  slowestSpeedPercent,
  type TimelineClockPolicy,
  worldEarnedSimulationTime,
} from "@clockgrove/application";

/**
 * How far behind a place may be before its time slows (issue 1971). Decision: 2,000 ms. An owner that
 * keeps up wakes on its planned alarm or within the 1 s recovery alarm (`RECOVERY_ALARM_MS`), so this
 * is twice the most it trails by.
 */
export const PLACE_BEHIND_MS = 2_000;
/**
 * How long it must stay that far behind. Decision: 2,000 ms, so an alarm that came late, or a gap the
 * next few alarms make up, changes nobody's time.
 */
export const STILL_BEHIND_MS = 2_000;
/**
 * How long a slowed place must keep up before its time speeds up a step, and how often a place whose
 * time isn't the world's looks again. Decision: 5,000 ms, longer than slowing takes, so a place at
 * the edge of what it can do settles there and doesn't swing.
 */
export const PACE_LOOK_MS = 5_000;
/**
 * Work a minute overdue is a gap (a sleep, an outage), which the durable catch-up makes up, not a
 * place too busy to keep time.
 *
 * Decision (issue 1968, decision of 2026-12-23 21:00): a place is behind enough for a durable
 * catch-up Workflow when the earliest work it has due fell due a minute or more of wall time ago.
 * An owner keeping up wakes on its planned alarm, or within the 1 s recovery alarm, so work it has
 * only just fallen due trails by about a second however far away the database is; the shortest
 * sleep the catch-up storm curve measures (2 minutes, docs/runbooks/runtime.md "Runtime budgets and
 * load curves") is twice this, so every measured storm still catches up through its Workflow.
 */
export const CATCH_UP_BEHIND_MS = 60_000;
/** The longest wait a refused act is told of. Decision: 30 s, an act's own deadline in the mailbox. */
const MOST_RETRY_SECONDS = 30;

export interface PaceFacts {
  readonly policy: TimelineClockPolicy;
  readonly nextDueAt: bigint | null;
  readonly simulationTime: bigint;
}

/** Simulation milliseconds the earliest deadline `nextDueAt` trails the place's time by; 0 when none. */
export function simulationBehind(
  policy: TimelineClockPolicy,
  nextDueAt: bigint | null,
  wallTime: bigint,
): bigint {
  const earned = clockEarnedSimulationTime(policy, wallTime);
  return nextDueAt !== null && nextDueAt < earned ? earned - nextDueAt : 0n;
}

/** As `simulationBehind`, in wall milliseconds at the place's speed, as `projection_lag_ms` reports. */
export function wallMsBehind(
  policy: TimelineClockPolicy,
  nextDueAt: bigint | null,
  wallTime: bigint,
): number {
  const speed =
    BigInt(policy.simulationMillisecondsPerWallMillisecond) * BigInt(placeSpeedPercent(policy));
  return Number((simulationBehind(policy, nextDueAt, wallTime) * 100n) / speed);
}

export interface PaceChange {
  readonly speedPercent: number;
  /** The simulation time the place has reached, from which it goes on at the new speed. */
  readonly placeTime: bigint;
  readonly behindMs: number;
}

/**
 * Decides one place's speed from how far behind it is (issue 1971): the longer of how long its
 * earliest undone work has been due and how long its oldest act has waited to start. It lives in the
 * place's owner and reads nothing of any other place. What it decides is recorded before it counts,
 * so losing it loses only the few seconds it has watched.
 */
export class PlacePacer {
  #behindSince: bigint | undefined;
  #steadySince: bigint | undefined;
  #full = false;

  /** Whether it was too far behind at the slowest speed its owner allows when last looked at. */
  get full(): boolean {
    return this.#full;
  }

  /**
   * The change to record now, if any. `must`: an act has met more overdue work than it may run, so
   * the place slows without waiting to see whether it stays behind.
   */
  look(facts: PaceFacts, waitingMs: number, now: bigint, must = false): PaceChange | undefined {
    const { policy, nextDueAt, simulationTime } = facts;
    const lag = wallMsBehind(policy, nextDueAt, now);
    // Where time moves with play it waits for the world anyway: an act lives through its time first.
    if (!clockRunsOnItsOwn(policy) || lag >= CATCH_UP_BEHIND_MS) {
      this.#behindSince = this.#steadySince = undefined;
      this.#full = false;
      return undefined;
    }
    const behindMs = Math.max(lag, waitingMs);
    const speed = placeSpeedPercent(policy);
    const earned = clockEarnedSimulationTime(policy, now);
    const change = (speedPercent: number, reached: bigint) => ({
      speedPercent,
      placeTime: reached > simulationTime ? reached : simulationTime,
      behindMs,
    });
    if (must || behindMs > PLACE_BEHIND_MS) {
      this.#steadySince = undefined;
      this.#behindSince ??= now;
      if (!must && now - this.#behindSince < STILL_BEHIND_MS) return undefined;
      const slowest = slowestSpeedPercent(policy);
      if (speed <= slowest) {
        this.#full = true;
        return undefined;
      }
      this.#behindSince = undefined;
      const slower = Math.max(slowest, Math.floor(Math.min(speed, 100) / 2));
      // It is behind as it reaches the slowest speed: it takes no new act until its backlog clears.
      this.#full = slower === slowest;
      return change(slower, nextDueAt !== null && nextDueAt < earned ? nextDueAt : earned);
    }
    this.#behindSince = undefined;
    this.#full = false;
    if (policy.pace === undefined) return undefined;
    if (speed >= 100 && earned >= worldEarnedSimulationTime(policy, now))
      return change(100, earned);
    this.#steadySince ??= now;
    if (speed === CATCH_UP_SPEED_PERCENT || now - this.#steadySince < PACE_LOOK_MS)
      return undefined;
    this.#steadySince = now;
    return change(speed < 100 ? Math.min(100, speed * 2) : CATCH_UP_SPEED_PERCENT, earned);
  }

  /**
   * Seconds after which to try a new act again, while the place is too far behind at its slowest
   * speed: as long as its oldest work has waited. Undefined when it takes new acts. `facts` are the
   * place's own now, so it refuses as long as that lasts and no longer, whoever last looked and when.
   */
  retryAfterSeconds(
    { policy, nextDueAt }: Pick<PaceFacts, "policy" | "nextDueAt">,
    waitingMs: number,
    now: bigint,
  ): number | undefined {
    if (!this.#full || !clockRunsOnItsOwn(policy)) return undefined;
    if (placeSpeedPercent(policy) > slowestSpeedPercent(policy)) return undefined;
    const lag = wallMsBehind(policy, nextDueAt, now);
    const behindMs = Math.max(lag, waitingMs);
    if (lag >= CATCH_UP_BEHIND_MS || behindMs <= PLACE_BEHIND_MS) return undefined;
    return Math.min(MOST_RETRY_SECONDS, Math.ceil(behindMs / 1000));
  }
}
