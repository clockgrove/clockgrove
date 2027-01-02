import {
  AuthorizationRefusedError,
  BranchRefusedError,
  canonicalBytes,
  clockEarnedSimulationTime,
  type InLine,
  isClockCommand,
  isVisitorCommand,
  JournalRevisionConflictError,
  JournalRouteNotFoundError,
  type TimelineClockPolicy,
  undoActionOf,
  VisitorBusyError,
  visitorActKind,
  WaitingActTakenBackError,
  type WorldCommandResult,
  wallMsUntil,
} from "@clockgrove/application";
import {
  CommandIdempotencyInvariantError,
  ContractDecodeError,
  decodeCanonicalNode,
  encodeCanonicalNode,
} from "@clockgrove/contracts";
import {
  constructTrustedExecutionContext,
  type TrustedExecutionContext,
} from "@clockgrove/contracts/trusted";
import { sha256Hex, TIMED_ACT_KINDS } from "@clockgrove/kernel";
import type {
  PostgreSqlWaitingActs,
  RefusedAct,
  WaitingAct,
  WaitingActRefusal,
} from "@clockgrove/persistence";
import { now as clockNow } from "./clock.js";
import { OwnerMailboxError, SPACE_MAILBOX_BOUNDS } from "./mailbox.js";
import { OwnerMovedError } from "./owner-object.js";
import { bindPlayMetrics } from "./play-metrics.js";
import type { RuntimeScope } from "./types.js";
import { VISITOR_DENIED } from "./visitors.js";
import {
  runtimeFailureClass,
  type WorldCommandInput,
  worldCommandBytes,
} from "./world-commands.js";

/** Decision: one open burst per player, enough for the hundred acts of the harvest journey. */
const MAX_WAITING = 100;
/** Decision: a turn this near is waited for here; the owner's alarm brings a later one. */
const NEAR_MS = 1000;
/** Decision: a turn the world could not give is tried again after 1 s, then ever later up to this. */
const RETRY_AT_MOST_MS = 60_000;
/** Decision: how often a turn may fail for no known passing reason before the player is told. */
const UNKNOWN_FAILURES = 5;
/** Decision: refusals remembered here for a repeat; PostgreSQL keeps fewer for each player. */
const REFUSALS_KEPT = 1000;

const FAILED: WaitingActRefusal = {
  code: "world_command_failed",
  reason: "The world could not do this when its time came. Nothing happened.",
};

/** The place's clock, and the time its world has reached, which an advance may put ahead of the clock. */
export interface PlaceClock {
  readonly policy: TimelineClockPolicy;
  readonly simulationTime: bigint;
}

/** What the place's owner lends its line of waiting acts. */
export interface WaitingActsOwner {
  readonly now: () => bigint;
  /** One use of the table, over a connection of its own. */
  readonly store: <T>(
    scope: RuntimeScope,
    work: (store: PostgreSqlWaitingActs) => Promise<T>,
  ) => Promise<T>;
  readonly clock: (scope: RuntimeScope) => Promise<PlaceClock | undefined>;
  readonly submit: (
    input: WorldCommandInput,
    context: TrustedExecutionContext,
    inLine?: InLine,
  ) => Promise<WorldCommandResult>;
  readonly remember: (
    input: WorldCommandInput,
    context: TrustedExecutionContext,
    kind: string,
    result: WorldCommandResult,
  ) => Promise<void>;
  /** The receipt the command already has. */
  readonly stored: (
    input: WorldCommandInput,
    context: TrustedExecutionContext,
  ) => Promise<WorldCommandResult | undefined>;
  /** Whether the world's mode lets a player act now. */
  readonly takesActs: (
    input: WorldCommandInput,
    context: TrustedExecutionContext,
  ) => Promise<boolean>;
  /** Sets the owner's alarm within a second, unless it already is. */
  readonly arm: (scope: RuntimeScope) => Promise<void>;
  /** Keeps the owner alive while `work` runs. */
  readonly retain: (work: Promise<void>) => void;
}

interface Line {
  /** In the order given; the first is done next. */
  readonly acts: WaitingAct[];
  /** What the first was last told it waits for, which may be another player's act. */
  blocked?: { readonly until: bigint; readonly act?: string } | undefined;
  /** No turn is tried before this wall time, after `failures` in a row. */
  retryAt: number;
  failures: number;
  /** Turns are being given. */
  going: boolean;
}

interface Lines {
  readonly players: Map<string, Line>;
  readonly refused: Map<string, RefusedAct>;
}

/**
 * A player's acts that wait for their earlier one to end. PostgreSQL holds them, and the player is
 * answered at once: no request is held. This object is the owner's memory of them; a new owner
 * reads it again. Each turn submits the command as it was sent, so its receipt decides it once.
 */
export class WaitingActs {
  private known: Promise<Lines> | undefined;

  /** The claim found neither waiting acts nor refusals. */
  emptyAtClaim(): void {
    this.known ??= Promise.resolve({ players: new Map(), refused: new Map() });
  }
  /** Each player's acts are taken in the order they came: the last one, and how many are being taken. */
  private readonly arriving = new Map<string, { last: Promise<unknown>; count: number }>();

  /** The commands being answered, by id: what each asks, and how many ask it. */
  private readonly asking = new Map<string, { readonly requestHash: string; count: number }>();

  /** The acts being done or put in line, and the undo that lets those end and holds all others. */
  private readonly going = new Set<Promise<unknown>>();
  private undoing: Promise<void> | undefined;

  constructor(private readonly owner: WaitingActsOwner) {}

  /**
   * Does the act now, or keeps it in line and says so. An act that waits has no receipt yet to hold
   * its command id, so the id is held here against any other command, whatever it is.
   */
  async take(
    input: WorldCommandInput,
    context: TrustedExecutionContext,
  ): Promise<WorldCommandResult> {
    const { commandId } = input.command;
    const requestHash = askedHash(input, context);
    const asking = this.asking.get(commandId) ?? { requestHash, count: 0 };
    assertSame(commandId, requestHash, asking);
    this.asking.set(commandId, asking);
    asking.count += 1;
    try {
      const { players, refused } = await this.lines(input.scope);
      const kept =
        refused.get(commandId) ??
        [...players.values()]
          .flatMap(({ acts }) => acts)
          .find((waiting) => waiting.commandId === commandId);
      if (kept) assertSame(commandId, requestHash, kept);
      return await this.taken(input, context);
    } finally {
      asking.count -= 1;
      if (asking.count === 0) this.asking.delete(commandId);
    }
  }

  private async taken(
    input: WorldCommandInput,
    context: TrustedExecutionContext,
  ): Promise<WorldCommandResult> {
    const { type, payload } = input.command;
    const { personaId } = context;
    if (!isVisitorCommand(type) || personaId === undefined) {
      const result = await this.owner.submit(input, context);
      if (isClockCommand(type) || type === "world.advance") this.wake(input.scope);
      return result;
    }
    if (undoActionOf(type, payload)) return this.undo(input, context, personaId);
    const kind = visitorActKind(type, payload);
    // Reads and talk are never held, whatever else they wait for.
    if (kind === "read" || !TIMED_ACT_KINDS.includes(kind))
      return this.owner.submit(input, context);
    const player = this.arriving.get(personaId) ?? { last: Promise.resolve(), count: 0 };
    if (player.count >= MAX_WAITING) throw full();
    this.arriving.set(personaId, player);
    player.count += 1;
    const taken = player.last.then(
      bindPlayMetrics(() => this.besideUndo(() => this.inTurn(input, context, personaId))),
    );
    player.last = taken
      .catch(() => undefined)
      .finally(() => {
        player.count -= 1;
        if (player.count === 0) this.arriving.delete(personaId);
      });
    return taken;
  }

  /** Does `work` once no undo is under way; the next undo waits for it. */
  private async besideUndo<T>(work: () => Promise<T>): Promise<T> {
    while (this.undoing) await this.undoing;
    const doing = work();
    this.going.add(doing);
    try {
      return await doing;
    } finally {
      this.going.delete(doing);
    }
  }

  /**
   * Takes back an act once all its player sent before is done or in line. The journal settles what
   * waited behind it, so nobody's turn is given meanwhile, and the lines are read again after it.
   */
  private async undo(
    input: WorldCommandInput,
    context: TrustedExecutionContext,
    personaId: string,
  ): Promise<WorldCommandResult> {
    await this.arriving.get(personaId)?.last;
    while (this.undoing) await this.undoing;
    const done = Promise.withResolvers<void>();
    this.undoing = done.promise;
    try {
      await Promise.allSettled(this.going);
      return await this.owner.submit(input, context);
    } finally {
      const lines = await this.known?.catch(() => undefined);
      for (const { acts } of lines?.players.values() ?? []) acts.length = 0;
      this.known = undefined;
      this.undoing = undefined;
      done.resolve();
      this.wake(input.scope);
    }
  }

  private async inTurn(
    input: WorldCommandInput,
    context: TrustedExecutionContext,
    personaId: string,
  ): Promise<WorldCommandResult> {
    const { scope, command } = input;
    const { commandId } = command;
    const requestHash = askedHash(input, context);
    for (;;) {
      const { players, refused } = await this.lines(scope);
      const line = players.get(personaId) ?? { acts: [], retryAt: 0, failures: 0, going: false };
      const waiting = line.acts.find((act) => act.commandId === commandId);
      if (waiting) {
        assertSame(commandId, requestHash, waiting);
        return this.answer(scope, line, waiting);
      }
      const refusal = refused.get(commandId);
      if (refusal) {
        assertSame(commandId, requestHash, refusal);
        return refusedResult(refusal);
      }
      try {
        const inLine =
          line.acts.length > 0 ? { behind: await this.startOf(scope, personaId, line) } : undefined;
        return await this.owner.submit(input, context, inLine);
      } catch (error) {
        if (!(error instanceof VisitorBusyError)) throw error;
        if (line.acts.length >= MAX_WAITING) throw full();
        // A queued act reads its installation again at its turn. Never store the quote salt.
        const { installation: _installation, ...waitingInput } = input;
        const act: WaitingAct = {
          commandId,
          principalId: context.principalId,
          personaId,
          act: error.act.kind,
          takes: error.act.takes,
          requestHash,
          request: encodeCanonicalNode({ input: waitingInput, context }),
        };
        let added: WaitingAct | undefined;
        try {
          added = await this.owner.store(scope, (store) =>
            store.enqueue(act, worldCommandBytes(input, context.principalId)),
          );
        } catch (failure) {
          // It may have been written all the same: what is there is read again.
          this.known = undefined;
          throw failure;
        }
        if (!added) {
          // Kept by an owner before this one, or under another player's command.
          this.known = undefined;
          const now = await this.lines(scope);
          if (now.players.get(personaId)?.acts.some((kept) => kept.commandId === commandId))
            continue;
          if (now.refused.has(commandId)) continue;
          // Done since this repeat was sent: it has its receipt.
          const stored = await this.owner.stored(input, context);
          if (stored) return stored;
          throw new CommandIdempotencyInvariantError(commandId);
        }
        if (line.acts.length === 0) line.blocked = error.busy;
        line.acts.push(added);
        players.set(personaId, line);
        await this.owner.arm(scope);
        this.wake(scope);
        return this.answer(scope, line, act);
      }
    }
  }

  /** When the owner's alarm must come for a turn, in wall time; undefined when none is due by itself. */
  async nextAt(scope: RuntimeScope): Promise<number | undefined> {
    const { players } = await this.lines(scope);
    if (players.size === 0) return undefined;
    const clock = await this.owner.clock(scope);
    if (!clock?.policy.running) return undefined;
    const now = this.owner.now();
    let next: number | undefined;
    for (const [personaId, line] of players) {
      const wait = Number(msUntil(clock, startOf(clock, personaId, line, now), now));
      // One due already is being given its turn; the alarm comes back in case that is lost.
      const at = Math.max(clockNow() + (wait > 0 ? wait : NEAR_MS), line.retryAt);
      if (next === undefined || at < next) next = at;
    }
    return next;
  }

  /** Gives every player whose turn has come theirs. Nobody waits for it. */
  wake(scope: RuntimeScope): void {
    this.owner.retain(
      this.lines(scope)
        .then(async (lines) => {
          await Promise.all(
            [...lines.players].map(([personaId, line]) =>
              this.giveTurns(scope, lines, personaId, line),
            ),
          );
        })
        // The alarm set for the next turn tries again.
        .catch((error: unknown) =>
          console.error("waiting acts not reached", error instanceof Error ? error.name : ""),
        ),
    );
  }

  private async giveTurns(scope: RuntimeScope, lines: Lines, personaId: string, line: Line) {
    if (line.going) return;
    line.going = true;
    try {
      for (let act = line.acts[0]; act !== undefined; act = line.acts[0]) {
        const clock = await this.owner.clock(scope);
        if (!clock?.policy.running || clockNow() < line.retryAt) return;
        const now = this.owner.now();
        const wait = msUntil(clock, startOf(clock, personaId, line, now), now);
        if (wait > NEAR_MS) return;
        // The clock may be stopped or changed meanwhile, so it is asked again.
        if (wait > 0n) await new Promise((resolve) => setTimeout(resolve, Number(wait)));
        else {
          // An undo may have emptied the line while this waited for it.
          const goesOn = await this.besideUndo(async () =>
            line.acts[0] === act ? this.giveTurn(scope, lines, line, act) : true,
          );
          if (!goesOn) return;
        }
      }
      lines.players.delete(personaId);
    } finally {
      line.going = false;
    }
  }

  /** Whether the line goes on: the act is settled, or must wait longer, as `line` then says. */
  private async giveTurn(scope: RuntimeScope, lines: Lines, line: Line, act: WaitingAct) {
    let result: WorldCommandResult | undefined;
    let refusal: WaitingActRefusal | undefined;
    let sent: ReturnType<typeof sentAct> | undefined;
    try {
      sent = sentAct(
        act.request === null ? await this.owner.store(scope, (store) => store.resume(act)) : act,
      );
      const { input, context } = sent;
      if (!(await this.owner.takesActs(input, context))) return this.tryLater(line);
      result = await this.owner.submit(input, context, { turn: true });
    } catch (error) {
      if (error instanceof VisitorBusyError) {
        line.blocked = error.busy;
        // The place's own time may be behind what its clock has earned.
        const wait = wallMsUntil(error.policy, error.until, this.owner.now());
        return wait > 0n || this.tryLater(line);
      }
      // Reload the stored refusal and any other turns another place's undo settled.
      if (error instanceof WaitingActTakenBackError) {
        this.known = undefined;
        this.wake(scope);
        return false;
      }
      // The place has a new owner, which reads the line itself.
      if (error instanceof OwnerMovedError) {
        this.known = undefined;
        return false;
      }
      refusal = refusalOf(error);
      if (refusal === undefined) {
        if (passes(error) || line.failures + 1 < UNKNOWN_FAILURES) return this.tryLater(line);
        refusal = FAILED;
      }
    }
    if (sent) {
      try {
        await this.owner.remember(
          sent.input,
          sent.context,
          act.act,
          result ?? refusedResult({ ...act, refusal: refusal! }),
        );
      } catch (error) {
        // A vanished route can prevent both submission and history. Still settle the original answer.
        if (refusalOf(error) === undefined) return this.tryLater(line);
      }
    }
    try {
      await this.owner.store(scope, (store) => store.settle(act, refusal));
    } catch {
      // Submitted again, the command answers from its receipt.
      return this.tryLater(line);
    }
    if (refusal) {
      const { commandId, requestHash } = act;
      lines.refused.set(commandId, { commandId, requestHash, refusal });
      forgetOldest(lines.refused);
    }
    line.acts.shift();
    line.blocked = undefined;
    line.retryAt = 0;
    line.failures = 0;
    return true;
  }

  private tryLater(line: Line): false {
    line.retryAt = clockNow() + Math.min(NEAR_MS * 2 ** line.failures, RETRY_AT_MOST_MS);
    line.failures += 1;
    return false;
  }

  private lines(scope: RuntimeScope): Promise<Lines> {
    this.known ??= this.owner
      .store(scope, (store) => store.read())
      .then(({ waiting, refused }) => {
        const players = new Map<string, Line>();
        for (const act of waiting) {
          const line = players.get(act.personaId);
          if (line) line.acts.push(act);
          else players.set(act.personaId, { acts: [act], retryAt: 0, failures: 0, going: false });
        }
        return { players, refused: new Map(refused.map((act) => [act.commandId, act])) };
      });
    const reading = this.known;
    reading.catch(() => {
      if (this.known === reading) this.known = undefined;
    });
    return reading;
  }

  private async startOf(scope: RuntimeScope, personaId: string, line: Line, before = line.acts) {
    const clock = await this.owner.clock(scope);
    const free = clock ? startOf(clock, personaId, line, this.owner.now()) : 0n;
    return before.reduce((end, { takes }) => end + takes, free);
  }

  /** That the act waits, what its player still does and when it can start, as things stand. */
  private async answer(
    scope: RuntimeScope,
    line: Line,
    act: WaitingAct,
  ): Promise<WorldCommandResult> {
    const ahead = line.acts.slice(0, line.acts.indexOf(act));
    const startsAt = await this.startOf(scope, act.personaId, line, ahead);
    const clock = await this.owner.clock(scope);
    const now = this.owner.now();
    const time = clock ? timeOf(clock, now) : 0n;
    const own = clock?.policy.shared?.busy.find(
      ({ personaId, until }) => personaId === act.personaId && until > time,
    );
    const others = !own && line.blocked && line.blocked.until > time ? line.blocked : undefined;
    const busy = own ?? others;
    // Between two of their acts, the next one waiting is what they do.
    const next = ahead[0];
    return {
      commandId: act.commandId,
      outcome: "waiting",
      value: {
        status: "waiting",
        act: act.act,
        ...(busy
          ? {
              doing: {
                act: busy.act ?? null,
                until: busy.until.toString(),
                ...(others && { someoneElse: true as const }),
              },
            }
          : next && { doing: { act: next.act, until: startsAt.toString() } }),
        ahead: ahead.length,
        startsAt: startsAt.toString(),
        ...(clock?.policy.running && { startsInMs: Number(msUntil(clock, startsAt, now)) }),
      },
      events: [],
    };
  }
}

const full = () =>
  new OwnerMailboxError("owner_mailbox_full", SPACE_MAILBOX_BOUNDS.retryAfterSeconds);

const later = (left: bigint, right: bigint) => (left > right ? left : right);

const timeOf = ({ policy, simulationTime }: PlaceClock, now: bigint) =>
  later(clockEarnedSimulationTime(policy, now), simulationTime);

const msUntil = (clock: PlaceClock, until: bigint, now: bigint) =>
  until <= clock.simulationTime ? 0n : wallMsUntil(clock.policy, until, now);

/** When the first of a player's line can start: once they, and whoever it is done with, are free. */
function startOf(clock: PlaceClock, personaId: string, line: Line, now: bigint): bigint {
  const own = clock.policy.shared?.busy.find((busy) => busy.personaId === personaId)?.until ?? 0n;
  return later(later(own, line.blocked?.until ?? 0n), timeOf(clock, now));
}

/**
 * What an act asks and who asks it. A repeat the server builds again reads the state anew, so it
 * names another revision and time than the act already in line, and is still that act.
 */
const askedHash = (
  { scope, mcpClientId, command: { type, target, payload } }: WorldCommandInput,
  { principalId }: TrustedExecutionContext,
) =>
  sha256Hex(
    canonicalBytes({ scope, principalId, type, target, payload, mcpClientId: mcpClientId ?? null }),
  );

/** Another act under an id already given is a reuse. */
function assertSame(
  commandId: WaitingAct["commandId"],
  requestHash: string,
  known: { readonly requestHash: string },
) {
  if (known.requestHash !== requestHash) throw new CommandIdempotencyInvariantError(commandId);
}

/** The command and its sender, as they were when it was sent. */
function sentAct({ request }: WaitingAct) {
  const { input, context } = decodeCanonicalNode(request) as {
    readonly input: WorldCommandInput;
    readonly context: unknown;
  };
  return { input, context: constructTrustedExecutionContext(context) };
}

const refusedResult = ({ commandId, refusal }: RefusedAct): WorldCommandResult => ({
  commandId,
  outcome: "rejected",
  value: { status: "refused", refusal: { ...refusal, path: "command" } },
  events: [],
});

/** Why this act can never be done, whenever it is tried; undefined for any other failure. */
function refusalOf(error: unknown): WaitingActRefusal | undefined {
  if (error instanceof AuthorizationRefusedError)
    return { code: "authorization_refused", reason: VISITOR_DENIED };
  if (error instanceof BranchRefusedError || error instanceof JournalRouteNotFoundError)
    return { code: "space_not_found", reason: "The place this was for is no longer there." };
  if (error instanceof ContractDecodeError || error instanceof CommandIdempotencyInvariantError)
    return FAILED;
  return undefined;
}

/** A failure that says to try again, however often. */
const passes = (error: unknown) =>
  error instanceof JournalRevisionConflictError ||
  ![undefined, "internal"].includes(runtimeFailureClass(error));

function forgetOldest(refused: Map<string, RefusedAct>) {
  for (const commandId of refused.keys()) {
    if (refused.size <= REFUSALS_KEPT) return;
    refused.delete(commandId);
  }
}
