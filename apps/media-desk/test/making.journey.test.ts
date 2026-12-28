import { globSync, readFileSync } from "node:fs";
import type { PreparedCall } from "@clockgrove/media-factory/adapters/assetgrove.js";
import {
  type AssetgroveMakerConfig,
  assetgroveMaker,
} from "@clockgrove/media-factory/adapters/assetgrove.js";
import type { Maker } from "@clockgrove/media-factory/ports.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesk, type DeskDeps } from "../src/desk.js";
import { fixture, recordedDeps, smallPhoto } from "./recorded.js";

type Recorded = {
  requestId: string;
  costUsd: number;
  media?: { mediaType: string; base64: string };
};
const answers = JSON.parse(
  readFileSync(new URL("./fixtures/making/answers.json", import.meta.url), "utf8"),
) as Record<"picture" | "sound" | "reading" | "misreading", Recorded & { text?: string }>;
const answer = ({ media, ...rest }: Recorded & { text?: string }) => ({
  ...rest,
  ...(media
    ? { media: { mediaType: media.mediaType, bytes: Buffer.from(media.base64, "base64") } }
    : {}),
});
const worldArt = () => new Uint8Array(Buffer.from(answers.picture.media?.base64 ?? "", "base64"));
const routes = {
  painter: { model: "openai/gpt-image-2.6-sunburst", maxCostMicrousd: 60_000 },
  sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxCostMicrousd: 20_000 },
  reader: { maxCostMicrousd: 5_000 },
};

/** Assetgrove's own provider on recorded answers; `hold` keeps every answer back until released. */
function recorder(readings = [answers.reading], hold = false) {
  const calls: PreparedCall[] = [];
  const pending: (() => void)[] = [];
  const provider: AssetgroveMakerConfig["provider"] = async (call) => {
    calls.push(call);
    if (hold) await new Promise<void>((resolve) => pending.push(resolve));
    if (call.operation === "vision") return answer(readings.shift() ?? answers.reading);
    return answer(call.operation === "image" ? answers.picture : answers.sound);
  };
  return { calls, pending, maker: assetgroveMaker({ ...routes, provider }) };
}

async function deskWith(maker: Maker, overrides: Partial<DeskDeps> = {}) {
  const set = await recordedDeps("clear", { maker, sweepEveryMs: 0, ...overrides });
  return { ...set, desk: await createDesk(set.deps) };
}
const signal = () => new AbortController().signal;
const picture = (prompt = "A brass compass") => ({ kind: "image" as const, prompt });

afterEach(() => vi.restoreAllMocks());

describe("the desk makes pictures and sound through Assetgrove, within the owner's budget", () => {
  it("makes a picture and a sound and has a different model read the picture, offline", async () => {
    const { calls, maker } = recorder([answers.misreading, answers.reading]);
    const { desk } = await deskWith(maker);
    const made = await desk.make(picture(), { signal: signal() });
    expect(made).toMatchObject({
      ok: true,
      value: { mediaType: "image/png" },
      costMicrousd: 37_000,
    });
    const sound = await desk.make(
      { kind: "ambience", prompt: "Rain", durationS: 1 },
      { signal: signal() },
    );
    expect(sound).toMatchObject({
      ok: true,
      value: { mediaType: "audio/wav" },
      costMicrousd: 12_000,
    });
    if (!made.ok) throw new Error("no picture");
    const read = await desk.read(
      {
        picture: made.value,
        prompt: "Read the sign.",
        maxOutputTokens: 64,
        decode: (value) => value,
      },
      { signal: signal() },
    );
    // The answer that isn't JSON fails its reading, so the picture is read once more, not repainted.
    expect(read).toEqual({ ok: true, value: { sign: "Lantern Hal" }, costMicrousd: 4_000 });
    expect(calls.map((call) => [call.operation, call.route.model])).toEqual([
      ["image", "openai/gpt-image-2.6-sunburst"],
      ["audio", "elevenlabs/eleven-text-to-sound-v3"],
      ["vision", "google/gemini-3-flash"],
      ["vision", "google/gemini-3-flash"],
    ]);
    expect(desk.counts().spentMicrousd).toBe(53_000);
    expect(
      await (await deskWith(undefined as never)).desk.make(picture(), { signal: signal() }),
    ).toEqual({ ok: false, error: "off", costMicrousd: 0 });
  });

  it("reserves first, keeps an unknown cost whole and never lets calls at once pass the budget", async () => {
    const { calls, pending, maker } = recorder(undefined, true);
    const { desk } = await deskWith(maker, { budgetMicrousd: 100_000 });
    const first = desk.make(picture(), { signal: signal() });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    // 60,000 is reserved, so a second picture at once would pass 100,000: no call goes out.
    expect(await desk.make(picture(), { signal: signal() })).toEqual({
      ok: false,
      error: "budget",
      costMicrousd: 0,
    });
    expect(calls).toHaveLength(1);
    pending.shift()?.();
    expect(await first).toMatchObject({ ok: true, costMicrousd: 37_000 });
    expect(desk.counts().spentMicrousd).toBe(37_000);
    // A call that times out has no receipt: it keeps its whole reservation.
    const timedOut = await desk.make(picture(), { signal: AbortSignal.timeout(50) });
    expect(timedOut).toMatchObject({ ok: false, error: "cancelled" });
    await vi.waitFor(() => expect(desk.counts().spentMicrousd).toBe(97_000));
    expect(await desk.make(picture(), { signal: signal() })).toMatchObject({ error: "budget" });
    await desk.close();
  });

  it("cancels a call, and a result that lands later is zeroed and never handed on", async () => {
    let late: Uint8Array | undefined;
    let started = false;
    const slow: Maker = {
      ...recorder().maker,
      make: () => {
        started = true;
        return new Promise((resolve) =>
          setTimeout(() => {
            late = worldArt();
            resolve({
              ok: true,
              value: { bytes: late, mediaType: "image/png" },
              costMicrousd: 37_000,
            });
          }, 100),
        );
      },
    };
    const { desk } = await deskWith(slow);
    const cancel = new AbortController();
    const making = desk.make(picture(), { signal: cancel.signal });
    await vi.waitFor(() => expect(started).toBe(true));
    cancel.abort();
    expect(await making).toEqual({ ok: false, error: "cancelled", costMicrousd: "unknown" });
    await desk.close();
    expect(late?.every((byte) => byte === 0)).toBe(true);
    expect(desk.counts().spentMicrousd).toBe(37_000);
  });

  it("never sends a photo a player sent to the library, as sent, cleaned or kept", async () => {
    const { calls, maker } = recorder();
    const { desk: first, deps, items, worldTicket } = await deskWith(maker);
    const planted = await smallPhoto();
    const sent = await first.intake(
      await worldTicket({ kind: "photo", mode: "invited" }),
      planted.slice(),
    );
    expect(sent).toMatchObject({ status: "passed" });
    const kept = [...items.values()][0]?.bytes ?? new Uint8Array();
    const refused = async (desk: typeof first, bytes: Uint8Array) => {
      const reference = { bytes, mediaType: "image/jpeg", role: "style" as const };
      expect(
        await desk.make({ ...picture(), references: [reference] }, { signal: signal() }),
      ).toMatchObject({ error: "player-media" });
      const read = { picture: reference, prompt: "Read it.", maxOutputTokens: 64, decode: String };
      expect(await desk.read(read, { signal: signal() })).toMatchObject({ error: "player-media" });
    };
    for (const bytes of [planted, kept]) await refused(first, bytes);
    // After a restart the kept copy, the one a caller can still fetch, is refused all the same.
    await first.close();
    const desk = await createDesk(deps);
    await refused(desk, kept);
    const art = { bytes: worldArt(), mediaType: "image/png", role: "piece" as const };
    expect(
      await desk.make({ ...picture(), references: [art] }, { signal: signal() }),
    ).toMatchObject({ ok: true });
    const seen = calls.flatMap((call) => call.references.map((media) => Buffer.from(media.bytes)));
    const pieceOf = (bytes: Uint8Array) => Buffer.from(bytes.subarray(200, 264));
    expect(seen.some((bytes) => bytes.equals(Buffer.from(worldArt())))).toBe(true);
    for (const bytes of [planted, kept])
      expect(seen.some((sentOn) => sentOn.includes(pieceOf(bytes)))).toBe(false);
  });

  it("writes no prompt, reference label or perception to a log, the ledger or the finished file", async () => {
    const phrase = "Wren saw the lantern-keeper weeping by the eastern gate";
    const output: string[] = [];
    for (const name of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, name).mockImplementation(
        (...args) => void output.push(args.map(String).join(" ")),
      );
    for (const stream of [process.stdout, process.stderr])
      vi.spyOn(stream, "write").mockImplementation((chunk) => (output.push(String(chunk)), true));
    const { calls, maker } = recorder([answers.misreading, answers.misreading]);
    const saved: string[] = [];
    const { desk } = await deskWith(maker, {
      ledger: {
        load: async () => undefined,
        save: async (state) => void saved.push(JSON.stringify(state)),
      },
    });
    const references = [
      { bytes: worldArt(), mediaType: "image/png", role: "piece" as const, label: phrase },
    ];
    const made = await desk.make(
      { kind: "image", prompt: phrase, style: phrase, references },
      { signal: signal() },
    );
    if (!made.ok) throw new Error("no picture");
    await desk.read(
      { picture: made.value, prompt: phrase, maxOutputTokens: 64, decode: String },
      { signal: signal() },
    );
    await desk.close();
    expect(calls[0]?.prompt).toContain(phrase);
    expect(Buffer.from(made.value.bytes).includes(phrase)).toBe(false);
    expect(Buffer.from(made.value.bytes).includes("Wren")).toBe(false);
    expect(
      [...output, ...saved, JSON.stringify({ ...made, value: made.value.mediaType })].join("\n"),
    ).not.toContain("Wren");
  });

  it("refuses a reader that is the painter, and only the factory depends on the library", () => {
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
    const sources = globSync("apps/media-{desk,factory}/src/**/*.ts", { cwd: root });
    const importing = sources.filter((path) =>
      readFileSync(new URL(path, root), "utf8").includes("@clockgrove/assetgrove-make"),
    );
    expect(importing).toEqual(["apps/media-factory/src/adapters/assetgrove.ts"]);
    // The desk loads its adapter only once making is turned on, and never statically.
    const main = readFileSync(new URL("apps/media-desk/src/main.ts", root), "utf8");
    expect(main).not.toMatch(/from "@clockgrove\/media-factory\/adapters\/assetgrove\.js"/);
    expect(main).toContain('await import("@clockgrove/media-factory/adapters/assetgrove.js")');
    expect(fixture("making/answers.json").byteLength).toBeGreaterThan(0);
  });
});
