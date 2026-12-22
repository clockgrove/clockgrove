// Records in ./answers.json were made by hand, no model ran. Preloaded with --import through
// NODE_OPTIONS into the world host: answers each referee call to the AI gateway with the recorded
// answer whose action text is in the request, logs which action it answered and a digest of the call's
// authorization, and passes every other request on.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";

const answers = JSON.parse(readFileSync(new URL("answers.json", import.meta.url), "utf8"));
const gateway = "https://ai-gateway.vercel.sh/v4/ai/language-model";
const original = globalThis.fetch;

globalThis.fetch = async (input, init = {}) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url !== gateway || init.method !== "POST") return original(input, init);
  const body = new TextDecoder().decode(init.body);
  const found = answers.filter((answer) => body.includes(answer.action));
  if (found.length !== 1) throw new Error("No single recorded answer for this referee call");
  const { action, status, stream } = found[0];
  // Only a digest of the authorization header is logged, never the key.
  const authorization = createHash("sha256")
    .update(new Headers(init.headers).get("authorization") ?? "")
    .digest("hex");
  appendFileSync(
    String(process.env.REFEREE_REPLAY_LOG),
    `${JSON.stringify({ action, authorization })}\n`,
  );
  if (!stream) return new Response(null, { status });
  return new Response(stream.map((part) => `data: ${JSON.stringify(part)}\n\n`).join(""), {
    status,
    headers: { "content-type": "text/event-stream" },
  });
};
