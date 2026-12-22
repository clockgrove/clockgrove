import { type TalkReceipt, TERMINAL_TURN_PHASES } from "@clockgrove/contracts/client";
import { type CallTrace, type Traced, type TraceOptions, traceCall } from "./trace.js";
import {
  CLIENT_RESULT_CODES,
  type Refused,
  type SendTextOptions,
  type WorldAccess,
  type WorldClient,
} from "./world-client.js";

/**
 * Decision: up to 3 resends (4 attempts) of an interrupted Talk. An interruption means the owner was
 * lost, and a Durable Object's next incarnation takes the turn over at once, so the first resend
 * normally settles it; each attempt moves the turn past at least one checkpoint, so 3 covers losses
 * at successive phases. Only `503 turn_interrupted` or a stream without a final frame is resent;
 * after the last, the turn is left to the reopen path, which settles it from its durable status.
 */
const MAX_TALK_RESENDS = 3;
// Local presentation wait: three 45 s tool windows plus Queue delivery/recovery slack.
// Expiry preserves the pending turn for reopening; it never cancels or resends a tool.
const TOOL_PRESENTATION_WAIT_MS = 180_000;

/** Where a turn in flight is remembered across a reload; the web passes its session storage. */
export interface PendingTurnStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function memoryTurnStore(): PendingTurnStore {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
    removeItem: (key) => {
      items.delete(key);
    },
  };
}

interface PendingTurn {
  readonly sessionId: string;
  readonly messageId: string;
  readonly text: string;
}
export type TurnSettled = { readonly reloaded: true };
/** Presentation callbacks of a turn; provisional text is never kept as truth. */
export interface TurnHooks {
  readonly onProvisional?: (text: string) => void;
  readonly onPhase?: (phase: string) => void;
  /** The turn's input message ID, once it is known (a new send or a resumed turn). */
  readonly onTurn?: (messageId: string) => void;
  /** The turn is being settled again after a reload or an interrupted stream. */
  readonly onRecovered?: () => void;
}

const pendingKey = (sessionId: string) => `clockgrove.pending-turn.${sessionId}`;

/** The Talk turn protocol: send, stream, resend an interrupted turn, and settle it durably. */
export class ConversationTurns {
  // The input message IDs of the turns this client is running now.
  private readonly runningTurns = new Set<string>();
  constructor(
    private readonly world: WorldClient,
    private readonly access: () => WorldAccess | undefined,
    private readonly store: PendingTurnStore = memoryTurnStore(),
  ) {}

  private rememberPendingTurn(sessionId: string, turn: PendingTurn): void {
    try {
      this.store.setItem(pendingKey(sessionId), JSON.stringify(turn));
    } catch {
      // Storage is a convenience for reconnecting; the durable turn does not depend on it.
    }
  }
  private forgetPendingTurn(sessionId: string, messageId: string): void {
    try {
      // A completed request can settle after this tab has already saved its next message.
      if (this.readPendingTurn(sessionId)?.messageId === messageId)
        this.store.removeItem(pendingKey(sessionId));
    } catch {
      // See rememberPendingTurn.
    }
  }
  private readPendingTurn(sessionId: string): PendingTurn | undefined {
    try {
      const value = JSON.parse(
        this.store.getItem(pendingKey(sessionId)) ?? "null",
      ) as Partial<PendingTurn> | null;
      return typeof value?.messageId === "string" && typeof value.text === "string"
        ? { sessionId, messageId: value.messageId, text: value.text }
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * A private message in a stored session; the answer is part of its durable transcript. Streamed
   * deltas are only shown through `hooks`; a stream that ends early is settled from the durable
   * turn status and resumed by resending the same message ID, never from the tokens.
   */
  talk(
    sessionId: string,
    text: string,
    hooks: TurnHooks = {},
    options?: SendTextOptions,
  ): Traced<TalkReceipt | TurnSettled | Refused> {
    return traceCall<TalkReceipt | TurnSettled | Refused>(options, (trace) => {
      return this.runTurn(
        { sessionId, messageId: crypto.randomUUID(), text },
        hooks,
        false,
        trace,
        options?.personalDetailsTicket,
      );
    });
  }
  /** Settles the turn this client remembers for a session, if any (a reload mid-turn). */
  resumeTurn(
    sessionId: string,
    hooks: TurnHooks = {},
    options?: TraceOptions,
  ): Traced<TurnSettled | Refused | undefined> {
    return traceCall<TurnSettled | Refused | undefined>(options, async (trace) => {
      const pending = this.readPendingTurn(sessionId);
      // A turn this tab is still running (a send racing its conversation's load) is not recovered.
      if (!pending || this.runningTurns.has(pending.messageId)) return undefined;
      hooks.onTurn?.(pending.messageId);
      const status = await this.world.turnStatus(
        this.access(),
        sessionId,
        pending.messageId,
        trace,
      );
      if ("refused" in status) {
        if (status.refused !== "turn_not_found") return status;
        // Status can overtake the initial send before its durable turn is accepted.
        const result = await this.runTurn(pending, hooks, true, trace);
        return "refused" in result ? result : { reloaded: true };
      }
      if (status.phase === "completed") {
        this.forgetPendingTurn(sessionId, pending.messageId);
        return { reloaded: true };
      }
      if (status.phase === "cancelled") {
        this.forgetPendingTurn(sessionId, pending.messageId);
        return { refused: "turn_cancelled" };
      }
      if (TERMINAL_TURN_PHASES.includes(status.phase)) {
        this.forgetPendingTurn(sessionId, pending.messageId);
        return {
          refused: `Reply ${status.phase}${status.outcomeCode ? `: ${status.outcomeCode}` : ""}`,
        };
      }
      hooks.onRecovered?.();
      hooks.onPhase?.(status.phase);
      const result = await this.runTurn(pending, hooks, true, trace);
      return "refused" in result ? result : { reloaded: true };
    });
  }
  /** Whether this client left a turn of the session in flight (a reload mid-turn). */
  hasPendingTurn(sessionId: string): boolean {
    return this.readPendingTurn(sessionId) !== undefined;
  }

  private async runTurn(
    turn: PendingTurn,
    hooks: TurnHooks,
    recovered: boolean,
    trace: CallTrace,
    personalDetailsTicket?: string,
  ): Promise<TalkReceipt | TurnSettled | Refused> {
    this.runningTurns.add(turn.messageId);
    try {
      return await this.settleTurn(turn, hooks, recovered, trace, personalDetailsTicket);
    } finally {
      this.runningTurns.delete(turn.messageId);
    }
  }
  private async settleTurn(
    turn: PendingTurn,
    hooks: TurnHooks,
    recovered: boolean,
    trace: CallTrace,
    personalDetailsTicket?: string,
  ): Promise<TalkReceipt | TurnSettled | Refused> {
    this.rememberPendingTurn(turn.sessionId, turn);
    hooks.onTurn?.(turn.messageId);
    if (recovered) hooks.onRecovered?.();
    let resumed = recovered;
    for (let resend = 0; resend <= MAX_TALK_RESENDS; ++resend) {
      let provisional = "";
      let usedTool = false;
      let startedCallId: string | undefined;
      const outcome = await this.world.streamTalk(
        this.access(),
        turn,
        (delta) => {
          provisional += delta;
          hooks.onProvisional?.(provisional);
        },
        (phase, callId) => {
          if (phase === "tool_waiting" || phase === "tool_using" || phase === "approval_waiting") {
            usedTool = true;
            startedCallId = phase === "tool_using" ? callId : undefined;
          }
          hooks.onPhase?.(phase);
        },
        trace,
        personalDetailsTicket,
      );
      hooks.onProvisional?.("");
      if (outcome.kind !== "interrupted") {
        this.forgetPendingTurn(turn.sessionId, turn.messageId);
        this.world.measureOutcome(outcome.status, outcome.kind === "receipt");
        if (outcome.kind === "refused")
          return {
            refused: outcome.error,
            ...(outcome.safety === undefined ? {} : { safety: outcome.safety }),
            ...(outcome.personalDetails === undefined
              ? {}
              : { personalDetails: outcome.personalDetails }),
          };
        return resumed ? { reloaded: true } : outcome.receipt;
      }
      resumed = true;
      // A tool turn's stream ends by design once the tool takes over; that is not a recovery.
      if (usedTool) return this.waitForToolTurn(turn, hooks, startedCallId, trace);
      const status = await this.world.turnStatus(
        this.access(),
        turn.sessionId,
        turn.messageId,
        trace,
      );
      // A durable approval wait is where the stream hands off too; only another phase recovers.
      if (!("refused" in status) && status.phase === "approval_waiting") {
        hooks.onPhase?.(status.phase);
        return this.waitForToolTurn(turn, hooks, undefined, trace);
      }
      hooks.onRecovered?.();
      if (!("refused" in status)) {
        hooks.onPhase?.(status.phase);
        if (status.phase === "completed") {
          this.forgetPendingTurn(turn.sessionId, turn.messageId);
          return { reloaded: true };
        }
        if (TERMINAL_TURN_PHASES.includes(status.phase)) {
          this.forgetPendingTurn(turn.sessionId, turn.messageId);
          return {
            refused:
              status.phase === "cancelled"
                ? "turn_cancelled"
                : (status.outcomeCode ?? status.phase),
          };
        }
      }
    }
    return { refused: "reply interrupted; it will resume when the conversation is reopened" };
  }
  private async waitForToolTurn(
    turn: PendingTurn,
    hooks: TurnHooks,
    startedCallId: string | undefined,
    trace: CallTrace,
  ): Promise<TurnSettled | Refused> {
    const deadline = Date.now() + TOOL_PRESENTATION_WAIT_MS;
    const access = this.access();
    while (Date.now() < deadline && (access?.live?.() ?? true)) {
      const status = await this.world.turnStatus(
        this.access(),
        turn.sessionId,
        turn.messageId,
        trace,
      );
      if (!("refused" in status)) {
        if (status.phase !== "tool_waiting" || status.toolCallId !== startedCallId)
          startedCallId = undefined;
        hooks.onPhase?.(
          status.phase === "tool_waiting" && startedCallId !== undefined
            ? "tool_using"
            : status.phase,
        );
        if (status.phase === "completed") {
          this.forgetPendingTurn(turn.sessionId, turn.messageId);
          return { reloaded: true };
        }
        if (TERMINAL_TURN_PHASES.includes(status.phase)) {
          this.forgetPendingTurn(turn.sessionId, turn.messageId);
          return {
            refused:
              status.phase === "cancelled"
                ? "turn_cancelled"
                : (status.outcomeCode ?? status.phase),
          };
        }
      } else if (status.refused !== CLIENT_RESULT_CODES.runtimeUnavailable) return status;
      // Same one-second cadence as native turn recovery; all reads remain canonical.
      await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
    }
    return { refused: "Tool research is still pending; reopen the conversation to resume." };
  }
}
