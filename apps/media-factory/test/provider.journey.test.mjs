// test-tier: 0
// test-seconds: 3
// test-claim: A command makes no more provider calls than it was admitted and tells how many it made. Only refused submissions are free, even partway through a voice job, and finished media drops provider metadata.
import sharp from "sharp";
import { afterEach, expect, test, vi } from "vitest";
import wavefile from "wavefile";
import { assetgroveMaker, localMixer } from "../src/adapters/assetgrove.ts";
import { rekognitionClassifier } from "../src/adapters/rekognition.ts";
import { budget } from "../src/budget.ts";
import { uploadJudge } from "../src/checks.ts";
import { filterTranscript } from "../src/filters.ts";
import { run } from "../src/jobs.ts";
import { makingJobs } from "../src/making.ts";
import { readMaking } from "../src/settings.ts";
import { checksFor } from "../src/upload.ts";
import { answer, art, file } from "./fixture.mjs";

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
    failure: account.failure,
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

test("classify reports an AWS access refusal", async () => {
  const classifier = rekognitionClassifier({
    region: "us-east-1",
    credentials: { accessKeyId: "offline", secretAccessKey: "offline" },
    requestHandler: {
      async handle() {
        return {
          response: {
            statusCode: 400,
            headers: {},
            body: Buffer.from(
              JSON.stringify({ __type: "AccessDeniedException", message: "private" }),
            ),
          },
        };
      },
    },
  });
  const messages = [];
  const account = budget(5000, 4, (message) => messages.push(message));
  const jpeg = Buffer.from("photo");
  await expect(
    account.paid(
      options,
      classifier,
      { bytes: jpeg.length },
      () => classifier.classify(jpeg, options),
      () => null,
      "classify",
    ),
  ).rejects.toMatchObject({ $metadata: { httpStatusCode: 400 } });
  expect(messages).toEqual(["clockgrove-media: classify provider refused"]);
});

test("judge preserves HTTP refusals and timeouts", async () => {
  vi.stubEnv("AI_GATEWAY_API_KEY", "offline-key");
  for (const status of [401, 402, 403, 408, 504]) {
    const send = vi.fn(async () => recorded(status));
    vi.stubGlobal("fetch", send);
    const messages = [];
    await run(
      "check",
      { kind: "filters", judge: { model: "recorded", input: 1, output: 2 }, limitMicrousd: 1000 },
      Buffer.alloc(0),
      undefined,
      (message) => messages.push(message),
    );
    expect(send).toHaveBeenCalled();
    expect(messages).toEqual([
      "clockgrove-media: judge provider " + ([408, 504].includes(status) ? "timed out" : "refused"),
    ]);
  }
});

test("reread reports only the failed speech operation", async () => {
  const send = vi.fn(async () => recorded(429));
  vi.stubGlobal("fetch", send);
  const messages = [];
  const desk = jobs(budget(25000, 2, (message) => messages.push(message)));
  await desk.reread(
    { speaker: "Narrator", voice: { model: "deepgram/aura-2", id: "luna" }, words: "Welcome." },
    options,
  );
  expect(send).toHaveBeenCalledTimes(1);
  expect(messages).toEqual(["clockgrove-media: speech provider refused"]);
});

test("local rejections identify painter and judge input without submission", async () => {
  vi.stubEnv("AI_GATEWAY_API_KEY", "offline-key");
  const send = vi.fn(async () => recorded(503));
  vi.stubGlobal("fetch", send);
  const messages = [];
  const report = (message) => messages.push(message);
  const painter = { ...making.painter, model: "openai/gpt-image-2" };
  const result = await run(
    "paint",
    { answer, ...paid, qualifiedReader: "google/gemini-3-flash", making: { ...making, painter } },
    Buffer.alloc(0),
    undefined,
    report,
  );
  expect(result.calls).toBe(0);
  const decider = uploadJudge(
    { apiKey: "offline-key", model: "recorded", priceUsdPerMTok: { input: 1, output: 2 } },
    "factory",
  );
  const { judge } = checksFor({ decider }, budget(1000, 1, report).paid, () => {}, true).budgeted(
    options,
  );
  await filterTranscript(
    "private ".repeat(2400),
    { hate: true, violence: false, words: null },
    judge,
    options,
  );
  expect(send).not.toHaveBeenCalled();
  expect(messages).toEqual([
    "making.painter.model: invalid image request",
    "judge.input: text and questions exceed the request size limit",
  ]);
});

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
  expect(account.bill).toEqual({ calls: 1, providerRefusal: "key" });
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
    expect(account.bill).toEqual({ calls: 2, providerRefusal: "credit" });
  }
});

test("a command stops at the provider calls it was admitted and tells how many it made", async () => {
  vi.stubEnv("AI_GATEWAY_API_KEY", "offline-key");
  const media = { bytes: Buffer.from("no picture"), mediaType: "image/png" };
  const provider = vi.fn(async () => ({ requestId: "r", costUsd: 0.01, media }));
  const account = budget(1000000, 2);
  const desk = jobs(account, provider);
  const made = [];
  for (const prompt of ["A key.", "A lamp.", "A door."])
    made.push(await desk.make({ kind: "image", prompt }, options));
  expect(made.map(({ error }) => error)).toEqual(["output", "output", "budget"]);
  expect(provider).toHaveBeenCalledTimes(2);
  expect([account.bill, account.spent()]).toEqual([{ calls: 2 }, 20000]);

  const send = vi.fn(async () => recorded(503));
  vi.stubGlobal("fetch", send);
  const { calls } = await run("paint", { answer, ...paid, limitCalls: 1 }, Buffer.alloc(0));
  expect([calls, send.mock.calls.length]).toEqual([1, 1]);
});

test("a finished picture or sound carries the AI mark but not the prompt its provider wrote in it", async () => {
  const prompt = "Paint Ann hiding the key.";
  const blank = sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } });
  const xmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="">${prompt}</rdf:Description></rdf:RDF></x:xmpmeta>`;
  for (const type of ["png", "jpeg", "webp"]) {
    const image = blank.clone().withExif({ IFD0: { ImageDescription: prompt } });
    const bytes = await image.withXmp(xmp).toFormat(type).toBuffer();
    expect(bytes.includes(prompt)).toBe(true);
    const media = { bytes, mediaType: "image/" + type };
    const desk = jobs(budget(300000), async () => ({ requestId: "r", costUsd: 0.04, media }));
    const made = await desk.make({ kind: "image", prompt }, options);
    const finished = Buffer.from(made.value.bytes);
    expect((await sharp(finished).metadata()).format).toBe(type);
    expect(finished.includes(prompt)).toBe(false);
    expect(finished.includes("trainedAlgorithmicMedia")).toBe(true);
  }
  const wav = new wavefile.WaveFile();
  const samples = Int16Array.from({ length: 24000 }, (_, i) => 3000 * Math.sin(i / 10));
  wav.fromScratch(1, 24000, "16", samples);
  wav.set_PMX(xmp);
  const parts = [{ id: "a", file: "a", role: "effect", start: 0, name: "Rain" }];
  const mixed = await localMixer().mix(parts, new Map([["a", wav.toBuffer()]]), options);
  expect(Buffer.from(mixed.bytes).includes(prompt)).toBe(false);
});

test("a living painting reaches the reader and player as the same compact marked file", async () => {
  // The most detailed of the four cave block prints at living-painting resolution.
  const original = await sharp(file("../../docs/cave.webp"))
    .extract({ left: 1200, top: 0, width: 400, height: 400 })
    .resize(1024)
    .png()
    .toBuffer();
  vi.stubEnv("AI_GATEWAY_API_KEY", "offline-key");
  const requests = [];
  vi.stubGlobal("fetch", async (_, init) => {
    requests.push(JSON.parse(init.body));
    const providerMetadata = { gateway: { generationId: "gen_" + requests.length, cost: "0.001" } };
    return Response.json(
      requests.length === 1
        ? { images: [original.toString("base64")], providerMetadata }
        : {
            content: [{ type: "text", text: art.readings.cave }],
            usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
            finishReason: { unified: "stop" },
            providerMetadata,
          },
    );
  });
  const result = await run(
    "paint",
    { answer, ...paid, living: true, qualifiedReader: "google/gemini-3-flash" },
    Buffer.alloc(0),
  );
  const { bytes } = result;
  expect(result.painted).toBe(true);
  expect(requests).toHaveLength(2);
  expect(result.type).toBe("image/jpeg");
  expect(bytes.length).toBeLessThan(400_000);
  const images = requests[1].prompt[0].content.filter((part) => part.type === "file");
  expect(images).toHaveLength(1);
  expect(images[0].mediaType).toBe(result.type);
  expect(Buffer.from(images[0].data.data, "base64").equals(bytes)).toBe(true);
  const metadata = await sharp(bytes).metadata();
  expect(metadata).toMatchObject({
    format: "jpeg",
    width: 1024,
    height: 1024,
    chromaSubsampling: "4:4:4",
  });

  expect(metadata.xmp.toString()).toContain(
    "<Iptc4xmpExt:DigitalSourceType>http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia</Iptc4xmpExt:DigitalSourceType>",
  );
  const pixels = await sharp(original).raw().toBuffer();
  const decoded = await sharp(bytes).raw().toBuffer();
  // Keep RMS error below two levels per 8-bit channel on the detailed print.
  const squared = decoded.reduce((sum, value, i) => sum + (value - pixels[i]) ** 2, 0);
  expect(Math.sqrt(squared / pixels.length)).toBeLessThan(2);
});
