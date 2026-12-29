import {
  LIVING_REPORT_META,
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
  | { ok: false; code: string; reason: string; refusal: ReturnType<typeof livingRefusal> };

type Options<K extends keyof LivingInputs> = Omit<LivingInputs[K], "token">;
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
  return { ok: false, code: detail.error, reason: detail.reason, refusal: detail };
}

/** Private living worlds on the guest MCP endpoint. No identity or observations are cached. */
export class LivingWorldClient {
  constructor(private readonly connection: LivingConnection) {}

  private async call<K extends keyof LivingInputs, T>(
    name: K,
    args: LivingInputs[K],
    decode: (value: unknown, path: string) => T,
    report?: LivingReport,
  ): Promise<LivingResult<T>> {
    const reply = record(
      await this.connection.callTool({
        name,
        arguments: args,
        ...(report && { _meta: { [LIVING_REPORT_META]: report } }),
      }),
      name,
    );
    if (reply.isError === true) return refusal(reply.content);
    return { ok: true, value: decode(reply.structuredContent, name) };
  }

  /** Start from the pack. A repeatable start uses the same guest token and key. */
  start(
    options: Omit<LivingInputs["play_start"], "operation" | "privateWorldId" | "confirmation"> = {},
  ) {
    return this.call("play_start", options, livingStart);
  }

  /** Enter by invitation, return by token, or choose a listed world. */
  join(options: LivingInputs["play_join"]) {
    return this.call("play_join", options, livingAnswers.play_join);
  }

  list(token: string) {
    return this.call("play_worlds", { token }, livingAnswers.play_worlds);
  }

  invite(
    token: string,
    kind: LivingInputs["play_invite"]["kind"] = "play",
    options: Pick<Options<"play_invite">, "singleUse" | "personId"> = {},
  ) {
    return this.call("play_invite", { token, kind, ...options }, livingInvitation);
  }

  withdrawInvitation(token: string, kind: LivingInputs["play_invite"]["kind"] = "play") {
    return this.call("play_invite", { token, kind, withdraw: true }, livingWithdrawal);
  }

  leave(token: string, options: Options<"play_leave"> = {}) {
    return this.call("play_leave", { ...options, token }, livingAnswers.play_leave);
  }

  remove(token: string, personId: string) {
    return this.call("play_remove", { token, personId }, livingAnswers.play_remove);
  }

  /** Show each player their question before resubmitting with their confirmation. */
  restart(token: string, privateWorldId: string, confirmation?: string) {
    return this.call(
      "play_start",
      {
        token,
        privateWorldId,
        operation: "restart",
        ...(confirmation !== undefined && { confirmation }),
      },
      livingAnswers.play_start,
    );
  }

  /** Only send a confirmation when the keeper has agreed to lose access. */
  giveUp(token: string, privateWorldId: string, confirmation?: string) {
    return this.call(
      "play_start",
      {
        token,
        privateWorldId,
        operation: "give-up",
        ...(confirmation !== undefined && { confirmation }),
      },
      livingAnswers.play_start,
    );
  }

  look(
    token: string,
    { report, ...options }: Omit<Options<"play_look">, "clip"> & { report?: LivingReport } = {},
  ) {
    return this.call("play_look", { ...options, token }, livingAnswers.play_look, report);
  }

  /** Inspect outcome.status even on success. A refused act carries its own code and reason. */
  act(token: string, { report, ...options }: ActOptions & { report?: LivingReport }) {
    return this.call("play_act", { ...options, token }, livingAnswers.play_act, report);
  }

  /** Record a failed interpretation without acting or advancing the perception cursor. */
  notUnderstood(token: string, report: LivingReport & { words: string }) {
    return this.call(
      "play_act",
      { token },
      (value, path) => ({
        reportId: string(record(value, path).reportId, path + ".reportId"),
      }),
      report,
    );
  }

  why(token: string, options: Options<"play_why"> = {}) {
    return this.call("play_why", { ...options, token }, livingAnswers.play_why);
  }

  hint(token: string, options: Options<"play_hint"> = {}) {
    return this.call("play_hint", { ...options, token }, livingAnswers.play_hint);
  }

  /** Scores for current and finished games, as seen by this player. */
  games(token: string) {
    return this.call("play_games", { token }, livingAnswers.play_games);
  }

  undo(token: string, options: Options<"play_undo"> = {}) {
    return this.call("play_undo", { ...options, token }, livingAnswers.play_undo);
  }

  recap(token: string, options: Options<"play_recap"> = {}) {
    return this.call("play_recap", { ...options, token }, livingAnswers.play_recap);
  }

  notebook(token: string, options: Options<"play_notebook"> = {}) {
    return this.call("play_notebook", { ...options, token }, livingAnswers.play_notebook);
  }

  /** Keep the single-use pass private to its player. */
  pass(token: string) {
    return this.call("make_pass", { token }, livingAnswers.make_pass);
  }

  carryOn(pass: string, endOld = false) {
    return this.call("use_pass", { pass, endOld }, livingAnswers.use_pass);
  }
}
