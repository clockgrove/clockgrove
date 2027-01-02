import {
  LIVING_APPEND_META,
  LIVING_REPORT_META,
  type LivingCallBatch,
  type LivingInputs,
  type LivingReport,
  livingAnswers,
  livingClip,
  livingContent,
  livingInvitation,
  livingRefusal,
  livingStart,
  livingWithdrawal,
  record,
  string,
  w3cTraceparent,
} from "@clockgrove/contracts/client";
import type { Decode } from "./decode.js";
import { livingCode } from "./living-refusals.js";
import { type TraceOptions, traceCall } from "./trace.js";

/** The call surface of a connected MCP Client. Its owner also closes the connection. */
export interface LivingConnection {
  callTool(request: {
    name: string;
    arguments: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  }): Promise<unknown>;
}

/** Domain refusals are data. Transport failures and malformed answers reject the call. */
export type LivingResult<T> = { readonly traceId?: string } & (
  | {
      ok: true;
      value: T;
      /** The pictures, sound and longer words this answer came with, for this player alone. */
      content?: ReturnType<typeof livingContent>;
    }
  | {
      ok: false;
      code: string;
      unknownCode?: true;
      reason: string;
      refusal: ReturnType<typeof livingRefusal>;
    }
);

type Reporting = TraceOptions & { report?: LivingReport };
type Options<K extends keyof LivingInputs> = Omit<LivingInputs[K], "token"> & Reporting;
type Act = Options<"play_act">;
export type ActOptions = Pick<Act, "key" | "ticket" | "turnMedia" | "presents"> &
  (
    | { action: NonNullable<Act["action"]>; words?: never; retry?: never }
    | (Pick<Act, "toolId" | "targetId" | "confirm"> & {
        words: string;
        action?: never;
        retry?: never;
      })
    | { retry: string; action?: never; words?: never }
  );
type Look = Options<"play_look">;
type HearOptions = Pick<LivingInputs["play_hear"], "presents"> &
  Reporting &
  (
    | { sessionId: string; sequence: number; source: number }
    | { gameId: string; personId: string; from: number; until: number }
  );

function refusal(content: unknown): LivingResult<never> {
  const first = record(Array.isArray(content) ? content[0] : undefined, "content[0]");
  const text = string(first.text, "content[0].text");
  // MCP input validation may refuse before the guest handler supplies a JSON reason.
  const detail = livingRefusal(
    text.startsWith("{") ? JSON.parse(text) : { error: "invalid_tool_input", reason: text },
    "refusal",
  );
  return livingCode({
    ok: false as const,
    code: detail.error,
    reason: detail.reason,
    refusal: detail,
  });
}

type Outcome = ReturnType<typeof livingAnswers.play_act>["outcome"];

function markOutcome(outcome: Outcome) {
  if (outcome.status === "refused") return livingCode(outcome);
  return outcome.status === "preview" && outcome.code !== undefined
    ? livingCode({ ...outcome, code: outcome.code })
    : outcome;
}

function turn(value: unknown, path: string) {
  const answer = livingAnswers.play_act(value, path);
  return { ...answer, outcome: markOutcome(answer.outcome) };
}

function hint(value: unknown, path: string) {
  const answer = livingAnswers.play_hint(value, path);
  return { ...answer, outcome: answer.outcome && markOutcome(answer.outcome) };
}

function why(value: unknown, path: string) {
  const answer = livingAnswers.play_why(value, path);
  const past = answer.refusal;
  return { ...answer, refusal: past && { ...past, outcome: livingCode(past.outcome) } };
}

function history<T extends { acts: ReturnType<typeof livingAnswers.play_recap>["acts"] }>(
  decode: Decode<T>,
) {
  return (value: unknown, path: string) => {
    const { acts, ...answer } = decode(value, path);
    return { ...answer, acts: acts?.map((act) => ({ ...act, outcome: markOutcome(act.outcome) })) };
  };
}

function receipt(value: unknown, path: string) {
  return { reportId: string(record(value, path).reportId, path + ".reportId") };
}

/** Private living worlds on the guest MCP endpoint. No identity or observations are cached. */
export class LivingWorldClient {
  constructor(private readonly connection: LivingConnection) {}

  /** Raw MCP answer for any living tool, including shared tools without a typed method. */
  callTool(
    name: `play_${string}` | "news" | "gazette",
    args: Record<string, unknown>,
    report?: LivingReport,
    options?: TraceOptions,
  ) {
    return this.send(
      name,
      args,
      options,
      report && { [LIVING_REPORT_META]: report },
      (reply) => reply,
    );
  }

  private send<T>(
    name: string,
    args: Record<string, unknown>,
    options: TraceOptions | undefined,
    metadata: Record<string, unknown> | undefined,
    decode: (reply: Record<string, unknown>) => T,
  ) {
    return traceCall<T>(options, async (trace) => {
      const reply = record(
        await this.connection.callTool({
          name,
          arguments: args,
          _meta: { ...metadata, traceparent: trace.traceparent },
        }),
        name,
      );
      const meta = reply._meta;
      if (meta && typeof meta === "object" && "traceresponse" in meta) {
        try {
          trace.traceId = w3cTraceparent(meta.traceresponse, "traceresponse").slice(3, 35);
        } catch {
          // Missing or malformed telemetry never changes a tool result.
        }
      }
      return decode(reply);
    });
  }

  /** Append calls once per batch ID to this player's original receipt. */
  appendCalls(token: string, batch: LivingCallBatch, options: TraceOptions = {}) {
    return this.call("play_act", { ...options, token }, receipt, { [LIVING_APPEND_META]: batch });
  }

  private call<K extends keyof LivingInputs, T>(
    name: K,
    { report, traceparent, ...args }: LivingInputs[K] & Reporting,
    decode: (value: unknown, path: string) => T,
    metadata?: Record<string, unknown>,
  ) {
    return this.send<LivingResult<T>>(
      name,
      args,
      traceparent === undefined ? undefined : { traceparent },
      metadata ?? (report && { [LIVING_REPORT_META]: report }),
      (reply) => {
        if (reply.isError === true) return refusal(reply.content);
        const value = decode(reply.structuredContent, name);
        const beside = Array.isArray(reply.content) ? reply.content.slice(1) : [];
        const content = beside.length
          ? { content: livingContent(beside, name + ".content") }
          : undefined;
        // A look can carry the results of queued acts, even on a successful turn.
        const look = (value as { look?: ReturnType<typeof livingAnswers.play_look>["look"] }).look;
        if (look?.acts)
          return {
            ok: true,
            ...content,
            value: {
              ...value,
              look: {
                ...look,
                acts: look.acts.map((act) =>
                  act.code === undefined ? act : livingCode({ ...act, code: act.code }),
                ),
              },
            },
          };
        return { ok: true, value, ...content };
      },
    );
  }

  /** Start from the pack. A repeatable start uses the same guest token and key. */
  start(
    options: Omit<LivingInputs["play_start"], "operation" | "privateWorldId" | "confirmation"> &
      Reporting = {},
  ) {
    return this.call("play_start", options, livingStart);
  }

  /** Enter by invitation, return by token, or choose a listed world. */
  join(options: LivingInputs["play_join"] & Reporting) {
    return this.call("play_join", options, livingAnswers.play_join);
  }

  /** A trusted program may name its guest in place of a token, as when starting or joining. */
  list(who: string | { guest: string }, options: Reporting = {}) {
    const caller = typeof who === "string" ? { token: who } : { guest: who.guest };
    return this.call("play_worlds", { ...options, ...caller }, livingAnswers.play_worlds);
  }

  invite(
    token: string,
    kind: LivingInputs["play_invite"]["kind"] = "play",
    options: Pick<Options<"play_invite">, "singleUse" | "personId" | "report" | "traceparent"> = {},
  ) {
    return this.call("play_invite", { token, kind, ...options }, livingInvitation);
  }

  withdrawInvitation(
    token: string,
    kind: LivingInputs["play_invite"]["kind"] = "play",
    options: Reporting = {},
  ) {
    return this.call("play_invite", { ...options, token, kind, withdraw: true }, livingWithdrawal);
  }

  leave(token: string, options: Options<"play_leave"> = {}) {
    return this.call("play_leave", { ...options, token }, turn);
  }

  remove(token: string, personId: string, options: Reporting = {}) {
    return this.call("play_remove", { ...options, token, personId }, livingAnswers.play_remove);
  }

  /** Show each player their question before resubmitting with their confirmation. */
  restart(token: string, privateWorldId: string, confirmation?: string, options: Reporting = {}) {
    return this.call(
      "play_start",
      {
        ...options,
        token,
        privateWorldId,
        operation: "restart",
        ...(confirmation !== undefined && { confirmation }),
      },
      livingAnswers.play_start,
    );
  }

  /** Only send a confirmation when the keeper has agreed to lose access. */
  giveUp(token: string, privateWorldId: string, confirmation?: string, options: Reporting = {}) {
    return this.call(
      "play_start",
      {
        ...options,
        token,
        privateWorldId,
        operation: "give-up",
        ...(confirmation !== undefined && { confirmation }),
      },
      livingAnswers.play_start,
    );
  }

  /** With `clip`, collects pending turn media or a radio play as content, without a new look. */
  look(
    token: string,
    options: Pick<Look, "presents" | "report" | "traceparent"> & { clip: string },
  ): Promise<LivingResult<ReturnType<typeof livingClip>>>;
  look(
    token: string,
    options?: Omit<Look, "clip">,
  ): Promise<LivingResult<ReturnType<typeof livingAnswers.play_look>>>;
  look(token: string, options: Look = {}): Promise<LivingResult<object>> {
    return this.call(
      "play_look",
      { ...options, token },
      options.clip === undefined ? livingAnswers.play_look : livingClip,
    );
  }

  /** Inspect outcome.status even on success. A refused act carries its own code and reason. */
  act(token: string, options: ActOptions & Reporting) {
    return this.call("play_act", { ...options, token }, turn);
  }

  /** Record a failed interpretation without acting or advancing the perception cursor. */
  notUnderstood(
    token: string,
    report: LivingReport & { words: string },
    options: TraceOptions = {},
  ) {
    return this.call("play_act", { ...options, token, report }, receipt);
  }

  why(token: string, options: Options<"play_why"> = {}) {
    return this.call("play_why", { ...options, token }, why);
  }

  hint(token: string, options: Options<"play_hint"> = {}) {
    return this.call("play_hint", { ...options, token }, hint);
  }

  /** Scores for current and finished games, as seen by this player. */
  games(token: string, options: Reporting = {}) {
    return this.call("play_games", { ...options, token }, livingAnswers.play_games);
  }

  undo(token: string, options: Options<"play_undo"> = {}) {
    return this.call("play_undo", { ...options, token }, turn);
  }

  recap(token: string, options: Options<"play_recap"> = {}) {
    return this.call("play_recap", { ...options, token }, history(livingAnswers.play_recap));
  }

  /** Hide another player’s words throughout this world. */
  mute(token: string, personId: string) {
    return this.call("play_mute", { token, personId }, livingAnswers.play_mute);
  }

  /** List this listener’s muted players privately. */
  muted(token: string) {
    return this.call("play_muted", { token }, livingAnswers.play_muted);
  }

  /** Hear a player’s words again. */
  unmute(token: string, personId: string) {
    return this.call("play_unmute", { token, personId }, livingAnswers.play_unmute);
  }

  notebook(token: string, options: Options<"play_notebook"> = {}) {
    return this.call("play_notebook", { ...options, token }, history(livingAnswers.play_notebook));
  }

  /** Hear what a character said they remember, or a stretch of a game that released its record. */
  hear(token: string, options: HearOptions) {
    return this.call("play_hear", { ...options, token }, livingAnswers.play_hear);
  }

  /** Every upload, or with one option where an upload or appeal stands, a search or the turn settings. */
  media(token: string, options: Options<"play_media"> = {}) {
    return this.call("play_media", { ...options, token }, livingAnswers.play_media);
  }

  /** Pass `agree` only after the player says yes to the notice from `media`. */
  sendMedia(token: string, { upload, ...options }: Options<"play_media_send">) {
    // The world reads the file as it arrives, so it must follow every other argument.
    return this.call(
      "play_media_send",
      { ...options, token, upload },
      livingAnswers.play_media_send,
    );
  }

  deleteMedia(token: string, options: Options<"play_media_delete">) {
    return this.call("play_media_delete", { ...options, token }, livingAnswers.play_media_delete);
  }

  /** The look and complete choices for a view, without generating pictures. */
  viewState(token: string, options: Reporting = {}) {
    return this.call("play_view_state", { ...options, token }, livingAnswers.play_view_state);
  }

  /** Take one choice exactly as `viewState` offers it in `may.act`. */
  viewAct(token: string, options: Options<"play_view_act">) {
    return this.call("play_view_act", { ...options, token }, turn);
  }

  viewPerceptions(token: string, options: Options<"play_view_perceptions">) {
    return this.call(
      "play_view_perceptions",
      { ...options, token },
      livingAnswers.play_view_perceptions,
    );
  }

  /** Read the player's news agreement, or change only the fields they asked for. */
  news(token: string, change: Omit<LivingInputs["news"], "token"> & TraceOptions = {}) {
    return this.call("news", { ...change, token }, livingAnswers.news);
  }

  /** The world's paper for a finished day. */
  gazette(day: number, options: TraceOptions = {}) {
    return this.call("gazette", { ...options, day }, livingAnswers.gazette);
  }

  /** Keep the single-use pass private to its player. */
  pass(token: string, options: TraceOptions = {}) {
    return this.call("make_pass", { ...options, token }, livingAnswers.make_pass);
  }

  carryOn(pass: string, endOld = false, options: TraceOptions = {}) {
    return this.call("use_pass", { ...options, pass, endOld }, livingAnswers.use_pass);
  }
}
