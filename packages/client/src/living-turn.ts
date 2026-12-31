import type { LivingAction, LivingReport, livingAnswers } from "@clockgrove/contracts/client";
import type { LivingResult, LivingWorldClient } from "./living-world.js";

type ModelCall = LivingReport["modelCalls"][number];
type Request = Pick<ModelCall, "feature" | "requestedModel" | "input">;
type Usage = Partial<
  Pick<ModelCall, "servedModel" | "inputTokens" | "outputTokens" | "costUsd" | "firstTextMs">
>;
type Call = <T>(request: Request, run: () => Promise<{ value: T; usage?: Usage }>) => Promise<T>;
type TurnResult = Awaited<ReturnType<LivingWorldClient["act"]>>;
type Visible = LivingResult<Omit<Extract<TurnResult, { ok: true }>["value"], "token">>;
type Context = { words: string; call: Call };

/** What a failed turn sent. Pass it back whole, as a new decision could choose another act. */
export interface LivingTurnRepeat {
  key: string;
  action: LivingAction;
  report: LivingReport & { words: string };
}

/**
 * The act was sent, but its answer was lost or could not be told. Run the turn again with `repeat`:
 * the world acts at most once and gives its first answer.
 */
export class LivingTurnError extends Error {
  readonly key: string;
  readonly reportId: string;
  constructor(
    cause: unknown,
    readonly repeat: LivingTurnRepeat,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "LivingTurnError";
    this.key = repeat.key;
    this.reportId = repeat.report.reportId;
  }
}

export interface LivingTurn extends Pick<LivingReport, "app" | "version" | "tool"> {
  token: string;
  words: string;
  look: ReturnType<typeof livingAnswers.play_look>["look"];
  traceparent?: string;
  now?: () => number;
  /** Names this act, so repeating it is safe. One is made when left out. */
  key?: string;
  /** From a `LivingTurnError`: sends the same act again without deciding anew. */
  repeat?: LivingTurnRepeat;
  decide(context: Context & { look: LivingTurn["look"] }): Promise<LivingAction | null>;
  answer(context: Context & { result: Visible | null }): Promise<string>;
}

function calls(now: () => number) {
  const modelCalls: ModelCall[] = [];
  const pending: Promise<unknown>[] = [];
  const call: Call = ({ feature, requestedModel, input }, run) => {
    const started = now();
    const index = modelCalls.length;
    const entry = {
      feature,
      requestedModel,
      ...(input && { input }),
      servedModel: null,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: null,
      firstTextMs: null,
      latencyMs: 0,
    };
    modelCalls.push(entry);
    const attempt = (async () => {
      try {
        const { value, usage = {} } = await run();
        modelCalls[index] = {
          ...entry,
          servedModel: usage.servedModel ?? null,
          inputTokens: usage.inputTokens ?? 0,
          outputTokens: usage.outputTokens ?? 0,
          costUsd: usage.costUsd ?? null,
          firstTextMs: usage.firstTextMs ?? null,
          latencyMs: Math.round(now() - started),
        };
        return value;
      } catch (error) {
        modelCalls[index] = { ...entry, failed: true, latencyMs: Math.round(now() - started) };
        throw error;
      }
    })();
    pending.push(attempt);
    return attempt;
  };
  return {
    call,
    async finish() {
      // Promise.all can reject while another provider is still answering.
      await Promise.allSettled(pending);
      return modelCalls;
    },
  };
}

/** A null decision reports misunderstood words without submitting an action. */
export async function runLivingTurn(
  play: LivingWorldClient,
  turn: LivingTurn,
): Promise<{ reportId: string; key: string; result: TurnResult | null; answer: string }> {
  const {
    token,
    words,
    look,
    app,
    version,
    tool,
    decide,
    answer: respond,
    traceparent,
    repeat,
    key = repeat?.key ?? crypto.randomUUID(),
    now = () => performance.now(),
  } = turn;
  const start = now();
  const reportId = repeat?.report.reportId ?? crypto.randomUUID();
  const options = traceparent === undefined ? {} : { traceparent };
  const decision = calls(now);
  const report = async () => ({
    reportId,
    app,
    version,
    tool,
    words,
    modelCalls: await decision.finish(),
  });
  let action: LivingAction | null;
  try {
    action = repeat?.action ?? (await decide({ words, look, call: decision.call }));
  } catch (error) {
    const receipt = await report();
    await play
      .notUnderstood(token, { ...receipt, elapsedMs: Math.round(now() - start) }, options)
      .catch(() => undefined);
    throw error;
  }
  const sent = repeat?.report ?? (await report());
  const failed = (error: unknown) =>
    action === null ? error : new LivingTurnError(error, { key, action, report: sent });
  let result: TurnResult | null = null;
  if (action === null) {
    await play.notUnderstood(token, sent, options);
  } else {
    try {
      result = await play.act(token, { action, key, report: sent, ...options });
    } catch (error) {
      throw failed(error);
    }
  }
  const response = calls(now);
  let answer: string | undefined;
  try {
    let visible: Visible | null = result;
    if (result?.ok) {
      const { token: _, ...value } = result.value;
      visible = { ok: true, value };
    }
    answer = await respond({ words, result: visible, call: response.call });
    return { reportId, key, result, answer };
  } catch (error) {
    throw failed(error);
  } finally {
    // A reporting outage must not turn a committed act into a retry.
    await play
      .appendCalls(
        result?.ok ? (result.value.token ?? token) : token,
        {
          reportId,
          batchId: crypto.randomUUID(),
          modelCalls: await response.finish(),
          elapsedMs: Math.round(now() - start),
          ...(answer !== undefined && { answerBytes: new TextEncoder().encode(answer).length }),
        },
        options,
      )
      .catch(() => undefined);
  }
}
