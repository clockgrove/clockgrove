// test-tier: 0
// test-seconds: 1
// test-claim: The paid guide funds a painting and both its reads, and settings enforce Assetgrove's reservation.
import { globSync, readFileSync } from "node:fs";
import { make, readPicture } from "@clockgrove/assetgrove-make";
import { expect, test, vi } from "vitest";
import { deployedFactory, localFactory } from "../../../infra/media-factory.ts";
import { assetgroveMaker } from "../src/adapters/assetgrove.ts";
import { makingJobs } from "../src/making.ts";
import {
  BOARD_FACTS,
  factBoard,
  factsPrompt,
  MAX_PIECES,
  readRequest,
} from "../src/picture/paint.ts";
import { MIN_PAINTER_MICROUSD, readMaking } from "../src/settings.ts";

const guide = readFileSync(new URL("../../../docs/protocols/settings.md", import.meta.url), "utf8");
const example = JSON.parse(guide.split("```json\n")[1].split("```")[0]);
const { making, limitMicrousd } = example.paid;

// Both painting.ts reads use readRequest with one image. Stop at submission, after
// Assetgrove's real gateway forecast (injecting a provider would bypass it).
async function reserve(maxMicrousd) {
  const maxCostUsd = maxMicrousd / 1e6;
  let submitted = false;
  const result = await readPicture(
    {
      ...readRequest(await factBoard()),
      painter: making.painter.model,
      route: { gateway: "vercel", model: "google/gemini-3-flash", maxCostUsd },
    },
    {
      apiKey: "offline",
      signal: new AbortController().signal,
      now: () => new Date(),
      capUsd: maxCostUsd,
      fetch: async (_, init) => {
        submitted = init.method === "POST";
        throw new Error("stop at submission");
      },
    },
  );
  if (!submitted) expect(result).toEqual({ ok: false, error: "cap", costUsd: 0 });
  return submitted;
}

test("the documented reader can qualify and check a painting", async () => {
  const config = readMaking(JSON.stringify(deployedFactory.parse(example).paid.making));
  expect(config.reader.model).toBe("google/gemini-3-flash");
  expect(await reserve(config.reader.maxCostMicrousd)).toBe(true);
});

test("the settings reader refuses one below the least painting reservation and names it", async () => {
  expect(await reserve(25_744)).toBe(false);
  expect(await reserve(25_745)).toBe(true);
  const routes = (maxMicrousd) => ({ ...making, reader: { maxMicrousd } });
  const paid = (cap) => ({ ...example.paid, making: routes(cap) });
  expect(() => readMaking(JSON.stringify(routes(25_744)))).toThrow(/reader.*maxMicrousd.*25745/);
  expect(readMaking(JSON.stringify(routes(25_745))).reader.maxCostMicrousd).toBe(25_745);
  await expect(localFactory(JSON.stringify({ paid: paid(25_744) }), "offline")).rejects.toThrow(
    /reader.*maxMicrousd.*25745/,
  );
  expect(deployedFactory.parse({ ...example, paid: paid(25_745) }).paid).toEqual(paid(25_745));
});

test("the job limit covers qualification, painting and a check", () => {
  expect(limitMicrousd).toBeGreaterThanOrEqual(
    making.painter.maxMicrousd + 2 * making.reader.maxMicrousd,
  );
});

test("the documented painter covers a moment with every reference", async () => {
  const { bytes, mediaType } = await factBoard();
  const reserved = async (maxMicrousd, pieces, quality) => {
    const maxCostUsd = maxMicrousd / 1e6;
    let submitted = false;
    await make(
      {
        kind: "image",
        prompt: factsPrompt(BOARD_FACTS),
        style: "x".repeat(1000),
        references: Array.from({ length: 1 + pieces }, (_, index) => ({
          role: index ? "piece" : "layout",
          label: "thing:cave.lantern",
          mediaType,
          bytes,
        })),
        route: { gateway: "vercel", model: making.painter.model, maxCostUsd, quality },
      },
      {
        apiKey: "offline",
        signal: new AbortController().signal,
        now: () => new Date(),
        capUsd: maxCostUsd,
        fetch: async () => {
          submitted = true;
          throw new Error("stop at submission");
        },
      },
    );
    return submitted;
  };
  expect(await reserved(making.painter.maxMicrousd, MAX_PIECES)).toBe(true);
  expect(await reserved(MIN_PAINTER_MICROUSD, 0)).toBe(false);
  for (const [quality, maxMicrousd] of [
    ["xhigh", 345000],
    ["max", 480000],
    ["auto", 480000],
  ]) {
    const reason = new RegExp("painter.maxMicrousd.*" + maxMicrousd + ".*" + quality);
    const paid = paidWith({ quality, maxMicrousd: maxMicrousd - 1 });
    expect(() => deployedFactory.parse({ ...example, paid })).toThrow(reason);
    await expect(localFactory(JSON.stringify({ paid }), "offline")).rejects.toThrow(reason);
    expect(() => readMaking(JSON.stringify(paid.making))).toThrow(reason);
    expect(
      readMaking(JSON.stringify(paidWith({ quality, maxMicrousd }).making)).painter.quality,
    ).toBe(quality);
    expect(await reserved(maxMicrousd, MAX_PIECES, quality)).toBe(true);
  }
  const low = { ...making, painter: { ...making.painter, maxMicrousd: MIN_PAINTER_MICROUSD - 1 } };
  expect(() => readMaking(JSON.stringify(low))).toThrow(/painter.*maxMicrousd.*77000/);
  const paid = JSON.stringify({ paid: { ...example.paid, making: low } });
  await expect(localFactory(paid, "offline")).rejects.toThrow(/painter.*maxMicrousd.*77000/);
});

test("a painting its price cap refuses says budget and costs nothing", async () => {
  const jobs = makingJobs(
    {
      painter: "painter",
      reader: "reader",
      speaks: false,
      maxCostMicrousd: () => 1,
      make: async () => ({ ok: false, error: "cap", costMicrousd: 0 }),
    },
    async (_, __, ___, work) => work(),
    () => false,
    () => false,
    new Set(),
  );
  const { signal } = new AbortController();
  expect(await jobs.make({ kind: "image", prompt: "x" }, { signal })).toEqual({
    ok: false,
    error: "budget",
    costMicrousd: 0,
  });
});
const routes = {
  painter: { model: "openai/gpt-image-2.6-sunburst", maxCostMicrousd: 60_000 },
  sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxCostMicrousd: 20_000 },
  reader: { maxCostMicrousd: 5_000 },
};
test("refuses a reader that is the painter, and only the factory depends on the library", () => {
  expect(() =>
    assetgroveMaker({
      ...routes,
      reader: { model: routes.painter.model, maxCostMicrousd: 5_000 },
      apiKey: "k",
    }),
  ).toThrow(/different model/);
  expect(() =>
    assetgroveMaker({
      ...routes,
      painter: { ...routes.painter, model: "google/gemini-3-flash" },
      apiKey: "k",
    }),
  ).toThrow(/different model/);
  const root = new URL("../../../", import.meta.url);
  const manifests = globSync(
    "{package.json,{apps,packages,templates,worlds,examples}/*/package.json}",
    { cwd: root },
  );
  const dependents = manifests.filter((path) =>
    readFileSync(new URL(path, root), "utf8").includes('"@clockgrove/assetgrove-make"'),
  );
  expect(dependents).toEqual(["apps/media-factory/package.json"]);
  const sources = globSync("apps/media-factory/src/**/*.ts", { cwd: root });
  const importing = sources.filter((path) =>
    readFileSync(new URL(path, root), "utf8").includes("@clockgrove/assetgrove-make"),
  );
  expect(importing).toEqual(["apps/media-factory/src/adapters/assetgrove.ts"]);
});

function paidWith(options) {
  return { ...example.paid, making: { ...making, painter: { ...making.painter, ...options } } };
}

// Stop the real SDK at the serialized gateway request, before a paid call.
async function submittedImage(settings) {
  const config = readMaking(JSON.stringify(settings.paid.making));
  const maker = assetgroveMaker({ ...config, apiKey: "offline" });
  const post = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 400 }));
  try {
    await maker.make(
      { kind: "image", prompt: "a lighthouse" },
      { signal: new AbortController().signal },
    );
    expect(post).toHaveBeenCalledTimes(1);
    const [url, init] = post.mock.calls[0];
    return (await new Request(url, init).json()).providerOptions.openai;
  } finally {
    post.mockRestore();
  }
}

test("configured painter gets the same effort from deployment and local media", async () => {
  const paid = paidWith({ quality: "medium", complexity: "low" });
  const deployed = deployedFactory.parse({ ...example, paid });
  const local = await localFactory(JSON.stringify({ paid }), "offline");
  for (const settings of [deployed, local])
    expect(await submittedImage(settings)).toEqual({
      quality: "medium",
      complexity: "low",
      background: "opaque",
      outputFormat: "png",
    });
});

test("default painter keeps the original image request", async () => {
  expect(await submittedImage(deployedFactory.parse(example))).toEqual({
    quality: "high",
    background: "opaque",
    outputFormat: "png",
  });
});

test("unsupported painter options fail in all configuration readers", async () => {
  for (const [options, reason] of [
    [{ model: "studio/ink", quality: "low" }, /quality.*GPT Image/],
    [{ model: "openai/gpt-image-2.5-flare", complexity: "low" }, /complexity.*2\.6/],
    [{ quality: "fine" }, /quality.*low/s],
    [{ complexity: "auto" }, /complexity.*medium/s],
  ]) {
    const paid = paidWith(options);
    expect(() => deployedFactory.parse({ ...example, paid })).toThrow(reason);
    await expect(localFactory(JSON.stringify({ paid }), "offline")).rejects.toThrow(reason);
    expect(() => readMaking(JSON.stringify(paid.making))).toThrow(reason);
  }
});
