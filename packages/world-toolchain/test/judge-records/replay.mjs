// Preloaded with --import: answers each AI gateway call with the recorded response for its
// judge model, transcript and asked items, so no model runs. Any other request throws.
import { appendFileSync, readFileSync } from "node:fs";

const answers = JSON.parse(readFileSync(String(process.env.JUDGE_REPLAY), "utf8"));
const gateway = "https://ai-gateway.vercel.sh/v4/ai/language-model";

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
  const found = answers.filter(
    (answer) =>
      answer.model === model &&
      answer.items.join() === items &&
      transcript.includes(answer.transcript),
  );
  if (found.length !== 1) throw new Error(`No single recorded answer for ${model} on ${items}`);
  appendFileSync(String(process.env.JUDGE_REPLAY_LOG), `${model} ${items}\n`);
  return new Response(JSON.stringify(found[0].response), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};
