import type { SentenceVerdict, ShadowDecider } from "@clockgrove/application";

/** One sentence as the judge reads it, with the text of the record it names. */
export interface AskedSentence {
  readonly text: string;
  readonly record?: string;
}
export type Verdicts = (sentence: AskedSentence) => SentenceVerdict;

/** The stand-in talk models name a record for what their record says, and none for a courtesy. */
const candid: Verdicts = ({ record }) => (record === undefined ? "no_claim" : "supported");

/** The verdicts a scripted judge gives on the state the runtime sends one. */
function verdictsOn(state: string, verdict: Verdicts): SentenceVerdict[] {
  const { sentences, records } = JSON.parse(state) as {
    sentences: { text: string; record: string | null }[];
    records: Record<string, { text: string }>;
  };
  return sentences.map(({ text, record }) =>
    verdict({ text, ...(record !== null && { record: records[record]!.text }) }),
  );
}

/** A judge with no model behind it: it calls no provider and costs nothing unless `usage` says so. */
export function scriptedJudge(
  verdict: Verdicts = candid,
  {
    calls = 0,
    inputTokens = 0,
    outputTokens = 0,
    costMicrousd = 0,
  }: {
    calls?: 0 | 1;
    inputTokens?: number;
    outputTokens?: number;
    costMicrousd?: number;
  } = {},
): ShadowDecider {
  return {
    async pick({ state }) {
      const [label, ...rest] = verdictsOn(state, verdict);
      return {
        status: "completed",
        label: label!,
        confidence: 1,
        choices: Object.fromEntries(rest.map((given, index) => [`s${index + 1}`, given])),
        model: "scripted",
        latencyMs: 0,
        costMicrousd,
        usage: { calls, inputTokens, outputTokens },
      };
    },
  };
}

/**
 * What a stand-in model gateway answers a judge's request with, or nothing for another decision.
 * `body` is the request to the gateway's `/decision-model`.
 */
export function judgeResponse(body: string, verdict: Verdicts = candid): Response | undefined {
  const { stateParts } = JSON.parse(body) as { stateParts?: { text?: string }[] };
  const state = stateParts?.map(({ text }) => text ?? "").join("") ?? "";
  if (!state.startsWith('{"speaker":')) return undefined;
  return Response.json({
    answers: Object.fromEntries(
      verdictsOn(state, verdict).map((choice, index) => [
        index === 0 ? "q" : `s${index}`,
        { type: "choice", choice },
      ]),
    ),
    usage: { inputTokens: 0, outputTokens: 0 },
    providerMetadata: { gateway: { cost: "0" } },
  });
}
