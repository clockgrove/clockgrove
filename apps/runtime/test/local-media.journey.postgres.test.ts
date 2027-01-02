// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6
// test-claim: Local commands log only picture failure codes and share the session cap while settling the world reservation.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { localMedia } from "../local/media.js";
import { localSpend } from "../local/spend.js";
import { worldMediaStore } from "../src/world-media-store.js";
import { art, recordedFactory } from "./recorded-factory.js";
import { withClient } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("logs only picture failure codes, holds both limits while painting and keeps a lost bill in full", async () => {
  const factory = new URL("../../media-factory/", import.meta.url);
  const answer = JSON.parse(
    readFileSync(new URL("../media-factory/test/fixtures/painting/answers.json", factory), "utf8"),
  ).cave[0];
  const making = {
    painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 80000 },
    reader: { maxMicrousd: 26000 },
    sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 20000 },
    speech: { maxMicrousd: 5000 },
    check: { maxMicrousd: 20000 },
  };

  function job(verb: string, body: object) {
    return new Request("https://factory/" + verb, {
      method: "POST",
      body: JSON.stringify(body) + "\n",
    });
  }
  const draw = localMedia();
  const picture = await draw(job("draw", { answer }));
  const png = Buffer.from(await picture.arrayBuffer());
  const start = png.indexOf(10) + 1;
  expect(png.subarray(start, start + 8).toString("hex")).toBe("89504e470d0a1a0a");
  expect(JSON.parse(png.toString("utf8", 0, start)).alt).toBeTruthy();
  const paint = () => job("paint", { answer, making, limitMicrousd: 100000 });
  const unavailable = await draw(paint());
  expect(unavailable.status).toBe(402);
  expect(unavailable.headers.get("x-media-failure")).toBe("not-configured");
  const { factory: recorded } = recordedFactory({ readings: [art.readings.cave] });
  const board = localMedia(
    {
      key: crypto.randomUUID(),
      spend: localSpend("fixture", 100000, "owner", "http://127.0.0.1:1234"),
    },
    recorded.mediaCommand,
  );
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(
      (await board(job("paint", { answer, making, living: true, limitMicrousd: 100000 }))).status,
    ).toBe(200);
    const broken = localMedia(undefined, async () => {
      throw new Error("raw factory diagnostics");
    });
    expect((await broken(job("draw", { answer }))).status).toBe(502);
    expect(warnings.mock.calls).toEqual([
      ['{"event":"picture-failed","reason":"unqualified"}'],
      ['{"event":"picture-failed","reason":"failed"}'],
    ]);
  } finally {
    warnings.mockRestore();
  }

  await runNativeWorldOwnerJourney("fixture/reference", async (owner) => {
    const store = worldMediaStore(
      (run) => withClient(owner.fixture.environment, run),
      owner.scope,
      200000,
    );
    const charged = () =>
      owner.sql("SELECT charged_microusd FROM clockgrove.rerun_budgets WHERE purpose='media'");
    const account = {
      key: crypto.randomUUID(),
      spend: localSpend("fixture", 144000, "owner", "http://127.0.0.1:1234"),
    };
    const status = async () =>
      (
        await account.spend(
          new Request("https://spend/status", { headers: { authorization: "Bearer owner" } }),
        )
      ).json();
    const host = localMedia(account, async (verb, frame, options) => {
      expect(await status()).toMatchObject({ spentMicrousd: 100000 });
      expect(await charged()).toBe("100000");
      const turn = await account.spend(
        new Request("https://spend/reserve", {
          method: "POST",
          body: JSON.stringify({ input: 1, output: 1000 }),
        }),
      );
      expect(turn.status).toBe(402);
      // Substitute only the paid adapters inside the real child process.
      return execFileSync(
        process.execPath,
        [fileURLToPath(new URL("clockgrove-media", factory)), verb],
        {
          env: {
            NODE_OPTIONS: "--import=" + new URL("test/preload.mjs", factory).href,
            RECORDING: "clear",
            AI_GATEWAY_API_KEY: options.gatewayKey,
          },
          input: frame,
          maxBuffer: 32 * 1024 * 1024,
        },
      );
    });
    const request = {
      holder: "alice",
      medium: "picture",
      moment: "cave",
      automatic: true,
      limitMicrousd: 100000,
      allowed: async () => true,
    } as const;
    const result = await store(request, async () => {
      const running = host(paint());
      expect((await host(paint())).status).toBe(503);
      const frame = Buffer.from(await (await running).arrayBuffer());
      const header = JSON.parse(frame.toString("utf8", 0, frame.indexOf(10)));
      expect(header).toMatchObject({ painted: true, spentMicrousd: 44000 });
      return { frame, spentMicrousd: header.spentMicrousd };
    });
    expect(result.status).toBe("made");
    expect(await charged()).toBe("44000");
    expect(await status()).toMatchObject({ spentMicrousd: 44000, refusedCalls: 1 });
    const controller = new AbortController();
    const lost = localMedia(account)(
      new Request(job("paint", { limitMicrousd: 100000 }), { signal: controller.signal }),
    );
    // Observe the synchronous debit before interrupting the real child, without waiting on a provider.
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    expect((await lost).status).toBe(502);
    expect(await status()).toMatchObject({ spentMicrousd: 144000 });
    expect((await host(paint())).status).toBe(402);
  });
});
