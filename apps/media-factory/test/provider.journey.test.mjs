// test-tier: 0
// test-seconds: 3
// test-claim: Only refused submissions are free, including a refusal partway through a voice job.
import { afterEach, expect, test, vi } from "vitest";
import wavefile from "wavefile";
import { assetgroveMaker } from "../src/adapters/assetgrove.ts";
import { budget } from "../src/budget.ts";
import { run } from "../src/jobs.ts";
import { makingJobs } from "../src/making.ts";
import { readMaking } from "../src/settings.ts";
import { answer } from "./fixture.mjs";

const making = {
  painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 300000 },
  reader: { maxMicrousd: 30000 },
  sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 20000 },
  speech: { maxMicrousd: 5000 },
  check: { maxMicrousd: 20000 },
};
const paid = { making, limitMicrousd: 360000 };
const credit = {
  error: {
    message:
      "AI Gateway requires a positive credit balance for all requests (including BYOK requests). …",
    type: "insufficient_funds",
  },
};
function recorded(status) {
  if (!status) throw new Error("timeout 402");
  return Response.json(
    status === 402 ? credit : { error: { message: "offline-key owner@example.com" } },
    { status },
  );
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("painter and reader refusals return the drawing with only a safe category on the bill", async () => {
  vi.stubEnv("AI_GATEWAY_API_KEY", "offline-key");
  const drawing = await run("draw", { answer }, Buffer.alloc(0));
  for (const [status, reason] of [
    [402, "credit"],
    [401, "key"],
    [403, "key"],
    [429, "rate"],
    [503],
    [0],
  ]) {
    const send = vi.fn(async () => recorded(status));
    vi.stubGlobal("fetch", send);
    const qualifiedReader = status === 401 ? undefined : "google/gemini-3-flash";
    const { bytes, ...header } = await run(
      "paint",
      { answer, ...paid, qualifiedReader },
      Buffer.alloc(0),
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1].method).toBe("POST");
    expect(bytes.equals(drawing.bytes)).toBe(true);
    expect(header.painted).toBe(false);
    expect(header.providerRefusal).toBe(reason);
    expect(header.spentMicrousd).toBe(reason ? 0 : "unknown");
    expect(JSON.stringify(header)).not.toMatch(/offline-key|owner@|positive credit/);
  }
});

function jobs(account, provider) {
  const maker = assetgroveMaker({
    ...readMaking(JSON.stringify(making)),
    bill: account.bill,
    apiKey: "offline-key",
    provider,
  });
  return makingJobs(
    maker,
    account.paid,
    () => false,
    () => false,
    new Set(),
  );
}
const options = { signal: new AbortController().signal };

test("a refused sound costs nothing and stops later submissions in the same command", async () => {
  const account = budget(20000);
  // Assetgrove supports effects through its replacement provider, not the Vercel audio route.
  const provider = vi.fn(async () => {
    throw recorded(403);
  });
  const desk = jobs(account, provider);
  for (const kind of ["sound-effect", "ambience"])
    expect(await desk.make({ kind, prompt: "Rain", durationS: 1 }, options)).toEqual({
      ok: false,
      error: "provider",
      costMicrousd: 0,
    });
  expect(provider).toHaveBeenCalledTimes(1);
  expect(account.bill).toEqual({ providerRefusal: "key" });
  expect(account.spent()).toBe(0);
});

test("the first line stays billed when the next line or its check is refused", async () => {
  const wav = new wavefile.WaveFile();
  wav.fromScratch(
    1,
    24000,
    "16",
    Int16Array.from({ length: 24000 }, (_, i) => (i < 12000 ? 3000 : 10000) * Math.sin(i / 10)),
  );
  const audio = Buffer.from(wav.toBuffer()).toString("base64");
  const line = {
    speaker: "Narrator",
    voice: { model: "deepgram/aura-2", id: "luna" },
    words: "Welcome.",
  };
  for (const check of [true, false]) {
    const send = vi
      .fn(async () => recorded(402))
      .mockResolvedValueOnce(
        Response.json({
          audio,
          providerMetadata: { gateway: { generationId: "gen_first", cost: "0.001" } },
        }),
      );
    vi.stubGlobal("fetch", send);
    const account = budget(check ? 21000 : 10000);
    const desk = jobs(account);
    const spoken = await desk.speak(check ? [line] : [line, line], options);
    const result = check ? await desk.checkLine(spoken.value[0], options) : spoken;
    expect(result).toEqual({ ok: false, error: "provider", costMicrousd: check ? 0 : 1000 });
    expect(send).toHaveBeenCalledTimes(2);
    expect(account.spent()).toBe(1000);
    expect(account.bill).toEqual({ providerRefusal: "credit" });
  }
});
