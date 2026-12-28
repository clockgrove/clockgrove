import { readFileSync } from "node:fs";
import { anthropicDescriber } from "@clockgrove/media-factory/adapters/anthropic.js";
import { gatewayJudge } from "@clockgrove/media-factory/adapters/judge.js";
import { noKnownImageMatcher } from "@clockgrove/media-factory/adapters/none.js";
import { openaiTranscriber } from "@clockgrove/media-factory/adapters/openai.js";
import { rekognitionClassifier } from "@clockgrove/media-factory/adapters/rekognition.js";
import type { ImageClassifier, ImageFindings } from "@clockgrove/media-factory/ports.js";
import type { DecisionRequest } from "@clockgrove/model-gateway";
import { describe, expect, it, vi } from "vitest";

const recorded = JSON.parse(
  readFileSync(new URL("./fixtures/recorded-http.json", import.meta.url), "utf8"),
);
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
const live = () => ({ signal: new AbortController().signal });
// Every request a hanging fake has received; the abort test aborts once all have arrived.
let hanging = 0;
const hangUntilAbort = (signal: AbortSignal | null | undefined) => {
  hanging += 1;
  return new Promise<never>((_, reject) =>
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
  );
};

function rekognition(hang = false) {
  const targets: string[] = [];
  const images: string[] = [];
  const client = {
    region: "eu-west-1",
    credentials: { accessKeyId: "AKIDRECORDED", secretAccessKey: "recorded" },
    requestHandler: {
      handle: async (
        request: { headers: Record<string, string>; body: string },
        options?: { abortSignal?: AbortSignal },
      ) => {
        if (hang) return hangUntilAbort(options?.abortSignal);
        const target = request.headers["x-amz-target"] as string;
        targets.push(target);
        images.push(JSON.parse(request.body).Image.Bytes);
        return {
          response: {
            statusCode: 200,
            headers: { "content-type": "application/x-amz-json-1.1" },
            body: new TextEncoder().encode(JSON.stringify(recorded.rekognition[target])),
          },
        };
      },
    },
  };
  return { client, targets, images };
}

function recordedFetch(
  answer: unknown,
  seen: { url?: string; init?: RequestInit }[],
  hang = false,
) {
  return async (url: string | URL | Request, init?: RequestInit) => {
    // The OpenAI SDK reads a local `data:` URL to build its multipart body; nothing leaves the host.
    if (String(url).startsWith("data:")) return fetch(url, init);
    seen.push({ url: String(url), ...(init ? { init } : {}) });
    if (hang) return hangUntilAbort(init?.signal);
    return new Response(JSON.stringify(answer), {
      status: 200,
      headers: { "content-type": "application/json", "request-id": "req_recorded" },
    });
  };
}

// The same port consumer, whatever stands behind the port.
async function photoNeedsBlur(classifier: ImageClassifier): Promise<number> {
  const { findings } = await classifier.classify(jpeg, live());
  return findings.faces.length + findings.plates.length;
}

describe("production adapters, offline against recorded answers", () => {
  it("Rekognition marks a plate found with no region as unlocated, so an open world can't pass it", async () => {
    const labels = recorded.rekognition["RekognitionService.DetectLabels"].Labels[0];
    const instances = labels.Instances;
    labels.Instances = [];
    try {
      const { findings } = await rekognitionClassifier(rekognition().client).classify(jpeg, live());
      const unlocated = {
        left: Number.NaN,
        top: Number.NaN,
        width: Number.NaN,
        height: Number.NaN,
      };
      expect(findings.plates).toEqual([unlocated]);
      // A missing coordinate stays missing, never zero.
      labels.Instances = [{ BoundingBox: { Left: 0.2, Width: 0.1, Height: 0.1 } }];
      const partial = await rekognitionClassifier(rekognition().client).classify(jpeg, live());
      expect(partial.findings.plates).toEqual([
        { left: 0.2, top: Number.NaN, width: 0.1, height: 0.1 },
      ]);
    } finally {
      labels.Instances = instances;
    }
  });

  it("each paid adapter states the most one call can cost", () => {
    expect(rekognitionClassifier(rekognition().client).maxCostMicrousd?.({ bytes: 1 })).toBe(4000);
    const anthropic = anthropicDescriber({
      apiKey: "k",
      model: "m",
      maxTokens: 100,
      inputMicrousdPerToken: 3,
      outputMicrousdPerToken: 15,
    });
    expect(anthropic.maxCostMicrousd?.({ bytes: 1 })).toBe((5000 + 2048 + 64) * 3 + 100 * 15);
    const openai = openaiTranscriber({
      apiKey: "k",
      model: "m",
      billing: { kind: "duration", microusdPerMinute: 6000 },
    });
    expect(openai.maxCostMicrousd?.({ bytes: 1, durationS: 1.2 })).toBe(300);
    expect(openai.maxCostMicrousd?.({ bytes: 1 })).toBeUndefined();
    // A token-billed model sends no output limit, so nothing bounds its cost.
    const tokens = openaiTranscriber({
      apiKey: "k",
      model: "m",
      billing: { kind: "tokens", inputMicrousdPerToken: 1, outputMicrousdPerToken: 1 },
    });
    expect(tokens.maxCostMicrousd?.({ bytes: 1, durationS: 1.2 })).toBeUndefined();
  });

  it("each paid SDK adapter builds its own client: a lost first request leads to exactly one request", async () => {
    // The first request is lost after it was sent; a retry would be a second, billed call.
    const lostThenAnswered =
      (answer: unknown, seen: unknown[]) =>
      async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).startsWith("data:")) return fetch(url, init);
        seen.push(url);
        if (seen.length === 1) throw new TypeError("fetch failed");
        return new Response(JSON.stringify(answer), {
          status: 200,
          headers: { "content-type": "application/json", "request-id": "req_recorded" },
        });
      };
    const openaiSeen: unknown[] = [];
    const transcriber = openaiTranscriber({
      apiKey: "k",
      model: "whisper-1",
      billing: { kind: "duration", microusdPerMinute: 6000 },
      fetch: lostThenAnswered(recorded.openai, openaiSeen) as typeof fetch,
    });
    await expect(transcriber.transcribe(new Uint8Array(8), live())).rejects.toThrow();
    expect(openaiSeen).toHaveLength(1);
    const anthropicSeen: unknown[] = [];
    const describer = anthropicDescriber({
      apiKey: "k",
      model: "m",
      inputMicrousdPerToken: 3,
      outputMicrousdPerToken: 15,
      fetch: lostThenAnswered(recorded.anthropic, anthropicSeen) as typeof fetch,
    });
    await expect(
      describer.describe(jpeg, { ...live(), instructions: "Describe." }),
    ).rejects.toThrow();
    expect(anthropicSeen).toHaveLength(1);
    // Rekognition sends four different requests per photo; a lost one is never sent again.
    const rekognitionSeen: string[] = [];
    const classifier = rekognitionClassifier({
      region: "eu-west-1",
      credentials: { accessKeyId: "AKIDRECORDED", secretAccessKey: "recorded" },
      requestHandler: {
        handle: async (request: { headers: Record<string, string> }) => {
          const target = request.headers["x-amz-target"] as string;
          rekognitionSeen.push(target);
          if (target === "RekognitionService.DetectModerationLabels")
            throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
          return {
            response: {
              statusCode: 200,
              headers: { "content-type": "application/x-amz-json-1.1" },
              body: new TextEncoder().encode(JSON.stringify(recorded.rekognition[target])),
            },
          };
        },
      } as never,
    });
    await expect(classifier.classify(jpeg, live())).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      rekognitionSeen.filter((target) => target === "RekognitionService.DetectModerationLabels"),
    ).toHaveLength(1);
    expect(rekognitionSeen).toHaveLength(4);
  });

  it("refuses a transcription whose usage doesn't fit the declared billing, and every call after it", async () => {
    const seen: { url?: string; init?: RequestInit }[] = [];
    const transcriber = openaiTranscriber({
      apiKey: "k",
      model: "gpt-4o-transcribe",
      billing: { kind: "tokens", inputMicrousdPerToken: 1, outputMicrousdPerToken: 1 },
      fetch: recordedFetch(recorded.openai, seen) as typeof fetch,
    });
    // The recorded answer reports seconds, which a token-billed configuration can't price.
    await expect(transcriber.transcribe(new Uint8Array(8), live())).rejects.toThrow(
      "doesn't fit the declared billing",
    );
    await expect(transcriber.transcribe(new Uint8Array(8), live())).rejects.toThrow(
      "fix the configuration",
    );
    expect(seen).toHaveLength(1);
    expect(() =>
      openaiTranscriber({ apiKey: "k", model: "m", billing: undefined as never }),
    ).toThrow("must be stated");
  });

  it("states no maximum once an answer's usage doesn't fit, so a budgeted desk reserves nothing more", async () => {
    const seen: { url?: string; init?: RequestInit }[] = [];
    const { usage: _omitted, ...noUsage } = recorded.openai as { usage?: unknown };
    const transcriber = openaiTranscriber({
      apiKey: "k",
      model: "gpt-4o-transcribe",
      billing: { kind: "duration", microusdPerMinute: 10_000 },
      fetch: recordedFetch(noUsage, seen) as typeof fetch,
    });
    expect(transcriber.maxCostMicrousd?.({ bytes: 1, durationS: 1.2 })).toBe(500);
    await expect(transcriber.transcribe(new Uint8Array(8), live())).rejects.toThrow(
      "doesn't fit the declared billing",
    );
    expect(transcriber.maxCostMicrousd?.({ bytes: 1, durationS: 1.2 })).toBeUndefined();
    expect(seen).toHaveLength(1);
  });

  it("Rekognition maps the four recorded answers to findings, with the image bytes sent", async () => {
    const { client, targets, images } = rekognition();
    const result = await rekognitionClassifier(client).classify(jpeg, live());
    expect(result).toEqual({
      findings: {
        sexualContent: true,
        bankCard: false,
        idDocument: false,
        child: true,
        violence: true,
        hateSymbol: false,
        faces: [
          { left: 0.1, top: 0.15, width: 0.2, height: 0.3 },
          { left: 0.6, top: 0.1, width: 0.18, height: 0.25 },
        ],
        plates: [{ left: 0.44, top: 0.81, width: 0.12, height: 0.05 }],
        text: ["OLD MILL ROAD"],
      },
      costMicrousd: 4000,
    });
    expect(targets.sort()).toEqual([
      "RekognitionService.DetectFaces",
      "RekognitionService.DetectLabels",
      "RekognitionService.DetectModerationLabels",
      "RekognitionService.DetectText",
    ]);
    expect(images).toEqual(Array(4).fill("/9j/4AECA//Z"));
  });

  it("an aborted call rejects through every SDK", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const pending = [
      rekognitionClassifier(rekognition(true).client).classify(jpeg, { signal }),
      anthropicDescriber({
        apiKey: "k",
        model: "m",
        inputMicrousdPerToken: 1,
        outputMicrousdPerToken: 1,
        fetch: recordedFetch({}, [], true) as typeof fetch,
      }).describe(jpeg, { signal, instructions: "Describe." }),
      openaiTranscriber({
        apiKey: "k",
        model: "m",
        billing: { kind: "duration", microusdPerMinute: 1 },
        fetch: recordedFetch({}, [], true) as typeof fetch,
      }).transcribe(jpeg, { signal }),
    ].map((call) =>
      call.then(
        () => "resolved",
        () => "rejected",
      ),
    );
    // Four Rekognition calls, one Anthropic and one OpenAI request are in flight.
    await vi.waitUntil(() => hanging === 6);
    controller.abort();
    expect(await Promise.all(pending)).toEqual(["rejected", "rejected", "rejected"]);
  });

  it("the port can be replaced: one consumer works with Rekognition and with a plain object", async () => {
    const plain: ImageFindings = {
      sexualContent: false,
      bankCard: false,
      idDocument: false,
      child: false,
      violence: false,
      hateSymbol: false,
      faces: [],
      plates: [{ left: 0, top: 0, width: 1, height: 1 }],
      text: [],
    };
    expect(await photoNeedsBlur(rekognitionClassifier(rekognition().client))).toBe(3);
    expect(
      await photoNeedsBlur({ classify: async () => ({ findings: plain, costMicrousd: 0 }) }),
    ).toBe(1);
  });

  it("Anthropic describes the JPEG under the given instructions and prices its usage", async () => {
    const seen: { url?: string; init?: RequestInit }[] = [];
    const describer = anthropicDescriber({
      apiKey: "k",
      fetch: recordedFetch(recorded.anthropic, seen) as typeof fetch,
      model: "claude-sonnet-4-5",
      inputMicrousdPerToken: 3,
      outputMicrousdPerToken: 15,
    });
    expect(
      await describer.describe(jpeg, { ...live(), instructions: "Never name anyone." }),
    ).toEqual({
      text: "A wooden table with a teapot and two cups by a window.",
      costMicrousd: 5100,
    });
    const body = JSON.parse(String(seen[0]?.init?.body));
    expect(seen[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(body.system).toBe("Never name anyone.");
    expect(body.messages[0].content[0].source).toEqual({
      type: "base64",
      media_type: "image/jpeg",
      data: "/9j/4AECA//Z",
    });
    const refusing = anthropicDescriber({
      apiKey: "k",
      fetch: recordedFetch(
        { ...recorded.anthropic, content: [], stop_reason: "refusal" },
        [],
      ) as typeof fetch,
      model: "claude-sonnet-4-5",
      inputMicrousdPerToken: 3,
      outputMicrousdPerToken: 15,
    });
    await expect(
      refusing.describe(jpeg, { ...live(), instructions: "Never name anyone." }),
    ).rejects.toThrow("no finished description (refusal)");
  });

  it("OpenAI transcribes the M4A sent under a neutral name and prices the reported seconds", async () => {
    const seen: { url?: string; init?: RequestInit }[] = [];
    const transcriber = openaiTranscriber({
      apiKey: "k",
      model: "whisper-1",
      billing: { kind: "duration", microusdPerMinute: 6000 },
      fetch: recordedFetch(
        {
          ...recorded.openai,
          segments: [
            { start: 0.125, end: 4, text: " Meet me by the old mill" },
            { start: 7.5, end: 11.75, text: " at noon." },
          ],
        },
        seen,
      ) as typeof fetch,
    });
    const m4a = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]);
    expect(await transcriber.transcribe(m4a, live())).toEqual({
      text: "Meet me by the old mill at noon.",
      times: [
        [23, 125, 4000],
        [32, 7500, 11750],
      ],
      costMicrousd: 1200,
    });
    expect(seen[0]?.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    const form = await new Request("http://recorded/", {
      method: "POST",
      body: seen[0]?.init?.body ?? null,
      headers: seen[0]?.init?.headers ?? {},
      duplex: "half",
    } as RequestInit).formData();
    const file = form.get("file") as File;
    expect(file.name).toBe("sound.m4a");
    expect(file.type).toBe("audio/mp4");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(m4a);
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.get("timestamp_granularities[]")).toBe("segment");
  });

  it("the judge maps a recorded completed decision to the engine's shadow outcome", async () => {
    const asked: DecisionRequest[] = [];
    const judge = gatewayJudge(
      { decide: async (request) => (asked.push(request), recorded.gateway) },
      { tenantId: "tenant-1", worldId: "world-1", actorId: "media-desk" },
    );
    const outcome = await judge.pick({
      alias: "personal-details",
      callId: "media-desk:words:1",
      state: "A wooden table.",
      options: { none: "No personal details" },
      instructions: "Judge.",
      questions: { full_name: "Is a full name present?" },
    });
    expect(outcome).toEqual({
      status: "completed",
      label: "none",
      confidence: 0.93,
      answers: { full_name: false },
      model: "judge-model",
      latencyMs: 412,
      costMicrousd: 85,
      reservedMicrousd: 400,
      usage: { calls: 1, inputTokens: 310, outputTokens: 4 },
    });
    expect(asked[0]?.question).toEqual({
      type: "choice",
      options: { none: "No personal details" },
      instructions: "Judge.",
    });
    expect(asked[0]?.questions).toEqual({
      full_name: { type: "boolean", instructions: "Is a full name present?" },
    });

    const timedOut = gatewayJudge(
      {
        decide: async () => ({
          status: "failed",
          code: "timeout",
          record: { ...recorded.gateway.record, costMicrousd: null, outcome: "failed" },
        }),
      } as never,
      { tenantId: "tenant-1", worldId: "world-1", actorId: "media-desk" },
    );
    const charged = await timedOut.pick({
      alias: "personal-details",
      callId: "media-desk:words:2",
      state: "A wooden table.",
      options: { none: "No personal details" },
      instructions: "Judge.",
    });
    expect([charged.status, charged.costMicrousd]).toEqual(["failed", 400]);
  });

  it("the shipped known-image matcher is not ready, so a desk accepts no photos", async () => {
    expect(noKnownImageMatcher.ready).toBe(false);
    await expect(
      noKnownImageMatcher.report({ world: "w", at: "2026-12-22T00:00:00Z" }),
    ).resolves.toBeUndefined();
  });
});
