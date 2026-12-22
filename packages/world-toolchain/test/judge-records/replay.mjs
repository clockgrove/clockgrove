// Preloaded with --import: answers each AI gateway call with the recorded response for its
// judge model, transcript and asked items, so no model runs. Any other request throws.
// When JUDGE_REPLAY_FAIL names a JSON list of {model, items, transcript, kind, times}, a matching
// request first fails `times` times in this process (null: always) as a timeout, an invalid
// answer with a reported cost, or an unavailable gateway, then gets its recorded answer.
import { appendFileSync, readFileSync } from "node:fs";

const answers = JSON.parse(readFileSync(String(process.env.JUDGE_REPLAY), "utf8"));
const failures = process.env.JUDGE_REPLAY_FAIL
  ? JSON.parse(readFileSync(process.env.JUDGE_REPLAY_FAIL, "utf8")).map((failure) => ({
      ...failure,
      failed: 0,
    }))
  : [];
const gateway = "https://ai-gateway.vercel.sh/v4/ai/language-model";
const json = (body, status) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = async (input, init = {}) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== gateway || init.method !== "POST") throw new Error(`Unexpected request to ${url}`);
  const model = new Headers(init.headers).get("ai-language-model-id");
  const body = JSON.parse(String(init.body));
  const transcript = body.prompt
    .filter((message) => message.role === "user")
    .flatMap((message) => message.content.map((part) => part.text))
    .join("\n");
  const items = body.responseFormat.schema.required.join();
  const failure = failures.find(
    (entry) =>
      entry.model === model &&
      entry.items === items &&
      transcript.includes(entry.transcript) &&
      (entry.times === null || entry.failed < entry.times),
  );
  if (failure) {
    failure.failed++;
    appendFileSync(String(process.env.JUDGE_REPLAY_LOG), `${model} ${items} ${failure.kind}\n`);
    if (failure.kind === "timeout")
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (failure.kind === "unavailable")
      return json(
        { error: { message: "Service unavailable", type: "internal_server_error" } },
        503,
      );
    return json(
      {
        content: [{ type: "text", text: '{"consistent":' }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 500, noCache: 500, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 50, text: 50, reasoning: 0 },
        },
        providerMetadata: { gateway: { cost: "0.001" } },
        warnings: [],
      },
      200,
    );
  }
  const found = answers.filter(
    (answer) =>
      answer.model === model &&
      answer.items.join() === items &&
      transcript.includes(answer.transcript),
  );
  if (found.length !== 1) throw new Error(`No single recorded answer for ${model} on ${items}`);
  appendFileSync(String(process.env.JUDGE_REPLAY_LOG), `${model} ${items}\n`);
  return json(found[0].response, 200);
};
