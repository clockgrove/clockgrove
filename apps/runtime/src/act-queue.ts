import {
  isClockCommand,
  isVisitorCommand,
  undoActionOf,
  VisitorBusyError,
  visitorActKind,
  wallMsUntil,
} from "@clockgrove/application";
import { TIMED_ACT_KINDS } from "@clockgrove/kernel";
import { OwnerMailboxError, SPACE_MAILBOX_BOUNDS } from "./mailbox.js";

/** One open burst per player. Allow the hundred simultaneous acts of the harvest journey. */
const MAX_PENDING = 100;

/** Only the order of still-connected requests lives here. PostgreSQL owns every busy end. */
export class ActQueue {
  private readonly players = new Map<string, { tail: Promise<void>; pending: number }>();
  private controls = 0;
  private readonly wake = new Set<() => void>();

  constructor(private readonly now: () => bigint) {}

  async run<T>(
    player: string,
    command: { type: string; payload: unknown },
    submit: () => Promise<T>,
  ): Promise<T> {
    // An undo takes back what kept its player busy, and moves the clock: whoever waits looks again.
    const undo = undoActionOf(command.type, command.payload) !== undefined;
    if (undo || !isVisitorCommand(command.type)) {
      const result = await submit();
      if (undo || isClockCommand(command.type) || command.type === "world.advance") {
        this.controls++;
        for (const wake of this.wake) wake();
      }
      return result;
    }
    const kind = visitorActKind(command.type, command.payload);
    if (kind === "read" || !TIMED_ACT_KINDS.includes(kind)) return this.atTurn(submit);
    const lane = this.players.get(player) ?? { tail: Promise.resolve(), pending: 0 };
    if (lane.pending >= MAX_PENDING)
      throw new OwnerMailboxError("owner_mailbox_full", SPACE_MAILBOX_BOUNDS.retryAfterSeconds);
    this.players.set(player, lane);
    lane.pending++;
    const result = lane.tail.then(() => this.atTurn(submit));
    const done = () => {
      if (--lane.pending === 0) this.players.delete(player);
    };
    lane.tail = result.then(done, done);
    return result;
  }

  private async atTurn<T>(submit: () => Promise<T>): Promise<T> {
    for (;;) {
      const before = this.controls;
      try {
        return await submit();
      } catch (error) {
        if (!(error instanceof VisitorBusyError)) throw error;
        if (before !== this.controls) continue;
        // A speed change can move this estimate. Always earn and check the time again.
        const delay = wallMsUntil(error.policy, error.until, this.now());
        if (!error.policy.running || delay > 0n)
          await new Promise<void>((resolve) => {
            const wake = () => {
              clearTimeout(timer);
              this.wake.delete(wake);
              resolve();
            };
            // Timers take a signed 32-bit millisecond count. A paused clock needs a control to restart.
            const timer = error.policy.running
              ? setTimeout(wake, Math.min(Number(delay), 2 ** 31 - 1))
              : undefined;
            this.wake.add(wake);
          });
      }
    }
  }
}
