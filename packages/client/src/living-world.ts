import {
  LIVING_APPEND_META,
  LIVING_REPORT_META,
  type LivingCallBatch,
  type LivingInputs,
  type LivingReport,
  livingAnswers,
  livingInvitation,
  livingRefusal,
  livingStart,
  livingWithdrawal,
  record,
  string,
} from "@clockgrove/contracts/client";
import type { Decode } from "./decode.js";
import { livingCode } from "./living-refusals.js";

/** The call surface of a connected MCP Client. Its owner also closes the connection. */
export interface LivingConnection {
  callTool(request: {
    name: string;
    arguments: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  }): Promise<unknown>;
}

/** Domain refusals are data. Transport failures and malformed answers reject the call. */
export type LivingResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: string;
      unknownCode?: true;
      reason: string;
      refusal: ReturnType<typeof livingRefusal>;
    };

type Reporting = { report?: LivingReport };
type Options<K extends keyof LivingInputs> = Omit<LivingInputs[K], "token"> & Reporting;
type Act = Options<"play_act">;
type ActOptions = Pick<Act, "key" | "ticket"> &
  (
    | { action: NonNullable<Act["action"]>; words?: never; retry?: never }
    | (Pick<Act, "toolId" | "targetId"> & { words: string; action?: never; retry?: never })
    | { retry: string; action?: never; words?: never }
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
  if (outcome.status !== "preview") return outcome;
  const { warning, results } = outcome.stakes;
  const mark = (result: typeof results.good) => ("code" in result ? livingCode(result) : result);
  return {
    ...(outcome.code === undefined ? outcome : livingCode({ ...outcome, code: outcome.code })),
    stakes: {
      ...outcome.stakes,
      ...(warning && { warning: livingCode(warning) }),
      results: { good: mark(results.good), fair: mark(results.fair), poor: mark(results.poor) },
    },
  };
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

  /** Raw MCP answer for any living tool, including shared and app-only tools. */
  callTool(
    name: `play_${string}` | `shared_${string}`,
    args: Record<string, unknown>,
    report?: LivingReport,
  ) {
    return this.connection.callTool({
      name,
      arguments: args,
      ...(report && { _meta: { [LIVING_REPORT_META]: report } }),
    });
  }

  /** Append calls once per batch ID to this player's original receipt. */
  appendCalls(token: string, batch: LivingCallBatch) {
    return this.call("play_act", { token }, receipt, { [LIVING_APPEND_META]: batch });
  }

  private async call<K extends keyof LivingInputs, T>(
    name: K,
    { report, ...args }: LivingInputs[K] & Reporting,
    decode: (value: unknown, path: string) => T,
    metadata?: Record<string, unknown>,
  ): Promise<LivingResult<T>> {
    const reply = record(
      await this.connection.callTool({
        name,
        arguments: args,
        ...(metadata || report ? { _meta: metadata ?? { [LIVING_REPORT_META]: report } } : {}),
      }),
      name,
    );
    if (reply.isError === true) return refusal(reply.content);
    const value = decode(reply.structuredContent, name);
    // A look can carry the results of queued acts, even on a successful turn.
    const look = (value as { look?: ReturnType<typeof livingAnswers.play_look>["look"] }).look;
    if (look?.acts)
      return {
        ok: true,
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
    return { ok: true, value };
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

  list(token: string, options: Reporting = {}) {
    return this.call("play_worlds", { ...options, token }, livingAnswers.play_worlds);
  }

  invite(
    token: string,
    kind: LivingInputs["play_invite"]["kind"] = "play",
    options: Pick<Options<"play_invite">, "singleUse" | "personId" | "report"> = {},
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

  look(token: string, options: Omit<Options<"play_look">, "clip"> = {}) {
    return this.call("play_look", { ...options, token }, livingAnswers.play_look);
  }

  /** Inspect outcome.status even on success. A refused act carries its own code and reason. */
  act(token: string, options: ActOptions & Reporting) {
    return this.call("play_act", { ...options, token }, turn);
  }

  /** Record a failed interpretation without acting or advancing the perception cursor. */
  notUnderstood(token: string, report: LivingReport & { words: string }) {
    return this.call("play_act", { token, report }, receipt);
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

  notebook(token: string, options: Options<"play_notebook"> = {}) {
    return this.call("play_notebook", { ...options, token }, history(livingAnswers.play_notebook));
  }

  /** Keep the single-use pass private to its player. */
  pass(token: string) {
    return this.call("make_pass", { token }, livingAnswers.make_pass);
  }

  carryOn(pass: string, endOld = false) {
    return this.call("use_pass", { pass, endOld }, livingAnswers.use_pass);
  }
}
