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

export interface LivingTurn extends Pick<LivingReport, "app" | "version" | "tool"> {
  token: string;
  words: string;
  look: ReturnType<typeof livingAnswers.play_look>["look"];
  traceparent?: string;
  now?: () => number;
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
): Promise<{ reportId: string; result: TurnResult | null; answer: string }> {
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
    now = () => performance.now(),
  } = turn;
  const start = now();
  const reportId = crypto.randomUUID();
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
    action = await decide({ words, look, call: decision.call });
  } catch (error) {
    const receipt = await report();
    await play
      .notUnderstood(token, { ...receipt, elapsedMs: Math.round(now() - start) }, options)
      .catch(() => undefined);
    throw error;
  }
  let result: TurnResult | null = null;
  if (action === null) {
    await play.notUnderstood(token, await report(), options);
  } else {
    result = await play.act(token, { action, report: await report(), ...options });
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
    return { reportId, result, answer };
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
