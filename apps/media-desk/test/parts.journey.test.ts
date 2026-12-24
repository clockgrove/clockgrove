import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createDesk } from "../src/desk.js";
import { ConfigError, readConfig } from "../src/main.js";
import { createDeskServer } from "../src/server.js";
import { recordedDeps } from "./recorded.js";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const OWNER = "an-owner-token-long-enough";
/** A stand-in credential, made from its setting's name. */
const fake = (name: string) => `fake-${name.toLowerCase()}`;
const keys = await recordedDeps("clear");

/** What every desk needs, whichever parts are on. */
const desk = {
  MEDIA_DESK_WORLD: "wickerfold",
  MEDIA_DESK_WORLD_PUBLIC_JWK: JSON.stringify(keys.worldKey),
  MEDIA_DESK_PRIVATE_JWK: JSON.stringify(keys.deskKey),
  MEDIA_DESK_OWNER_TOKEN: OWNER,
};
/** What uploads and making share: the kept store, its key, the budget and the gateway key. */
const paid = {
  MEDIA_DESK_KEEP_URI: "s3://owner-bucket/media-desk/kept?region=eu-west-1",
  MEDIA_DESK_STORE_ACCESS_KEY_ID: fake("MEDIA_DESK_STORE_ACCESS_KEY_ID"),
  MEDIA_DESK_STORE_SECRET_ACCESS_KEY: fake("MEDIA_DESK_STORE_SECRET_ACCESS_KEY"),
  MEDIA_DESK_BUDGET_MICROUSD: "5000000",
  AI_GATEWAY_API_KEY: fake("AI_GATEWAY_API_KEY"),
};
/** Every upload check, each with its provider's key. */
const checks = {
  MEDIA_DESK_HOLD_URI: "s3://owner-bucket/media-desk/hold?region=eu-west-1",
  AWS_REGION: "eu-west-1",
  AWS_ACCESS_KEY_ID: fake("AWS_ACCESS_KEY_ID"),
  AWS_SECRET_ACCESS_KEY: fake("AWS_SECRET_ACCESS_KEY"),
  ANTHROPIC_API_KEY: fake("ANTHROPIC_API_KEY"),
  MEDIA_DESK_DESCRIBE_MODEL: "claude-haiku-5-5",
  MEDIA_DESK_DESCRIBE_PRICE: JSON.stringify({
    inputMicrousdPerToken: 1,
    outputMicrousdPerToken: 5,
  }),
  OPENAI_API_KEY: fake("OPENAI_API_KEY"),
  MEDIA_DESK_TRANSCRIBE_MODEL: "whisper-1",
  MEDIA_DESK_TRANSCRIBE_BILLING: JSON.stringify({ kind: "duration", microusdPerMinute: 6000 }),
  MEDIA_DESK_JUDGE_MODEL: "anthropic/claude-haiku-5.5",
  MEDIA_DESK_JUDGE_PRICE_USD_PER_MTOK: JSON.stringify({ input: 1, output: 5 }),
};
const route = (model: string) => ({ model, maxMicrousd: 50_000 });
const making = {
  MEDIA_DESK_MAKING: JSON.stringify({
    painter: route("openai/gpt-image-2.6-sunburst"),
    sound: route("elevenlabs/eleven-text-to-sound-v3"),
    reader: { maxMicrousd: 5_000 },
  }),
};

function refusal(env: Record<string, string | undefined>): string | undefined {
  try {
    readConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  return undefined;
}

describe("each part of the desk is turned on separately and asks only for what it uses", () => {
  it("draws pictures with no provider, image check, store or budget", () => {
    const config = readConfig({ ...desk, MEDIA_DESK_PARTS: "pictures" });
    expect([...config.parts]).toEqual(["pictures"]);
    expect(config.uploads).toBeUndefined();
    expect(config.making).toBeUndefined();
    expect(config.store).toBeUndefined();
    expect(config.budgetMicrousd).toBeUndefined();
  });

  it("names each missing setting with the parts that need it, and never its value", () => {
    expect(refusal({ ...desk, MEDIA_DESK_OWNER_TOKEN: undefined })).toBe(
      "Missing or empty: MEDIA_DESK_PARTS (name the parts that are on: pictures, uploads, making)",
    );
    expect(refusal({ ...desk, MEDIA_DESK_PARTS: "making" })).toBe(
      "Missing or empty: AI_GATEWAY_API_KEY (making), MEDIA_DESK_BUDGET_MICROUSD (making), MEDIA_DESK_KEEP_URI (making), MEDIA_DESK_MAKING (making), MEDIA_DESK_STORE_ACCESS_KEY_ID (making), MEDIA_DESK_STORE_SECRET_ACCESS_KEY (making)",
    );
    expect(
      refusal({ ...desk, ...paid, MEDIA_DESK_PARTS: "uploads,making", ANTHROPIC_API_KEY: "  " }),
    ).toMatch(
      /^Missing or empty: ANTHROPIC_API_KEY \(uploads\), AWS_ACCESS_KEY_ID \(uploads\), .*MEDIA_DESK_MAKING \(making\)/u,
    );
    expect(refusal({ ...desk, MEDIA_DESK_PARTS: "pictures,sound" })).toBe(
      "MEDIA_DESK_PARTS names pictures, uploads, making only, not sound",
    );
    // A secret that is set but not the part's is not read, so it can't stop a part that is on.
    const message = refusal({ ...desk, ...checks, MEDIA_DESK_PARTS: "making", ...making });
    expect(message).not.toMatch(/AWS|ANTHROPIC|OPENAI|fake-/u);
  });

  it("makes pictures and sound with the gateway key, the kept store and a budget, no upload check", () => {
    const config = readConfig({ ...desk, ...paid, ...making, MEDIA_DESK_PARTS: "making" });
    expect(config.uploads).toBeUndefined();
    expect(config.making?.apiKey).toBe(paid.AI_GATEWAY_API_KEY);
    expect(config.store?.holdUri).toBeUndefined();
    expect(config.budgetMicrousd).toBe(5_000_000);
  });

  it.each(["uploads", "making"])("%s requires the owner's budget, with no default", (part) => {
    const env = { ...desk, ...paid, ...checks, ...making, MEDIA_DESK_PARTS: part };
    expect(readConfig(env).budgetMicrousd).toBe(5_000_000);
    expect(refusal({ ...env, MEDIA_DESK_BUDGET_MICROUSD: undefined })).toBe(
      `Missing or empty: MEDIA_DESK_BUDGET_MICROUSD (${part})`,
    );
  });

  it.each(Object.keys(checks))(
    "uploads don't start without %s: no check can be left out",
    (name) => {
      const env = { ...desk, ...paid, ...checks, MEDIA_DESK_PARTS: "pictures,uploads" };
      expect(readConfig(env).uploads).toBeDefined();
      expect(refusal({ ...env, [name]: undefined })).toBe(`Missing or empty: ${name} (uploads)`);
    },
  );
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** The desk's own start command (`pnpm start`), recording every module the process loads. */
async function startDesk(env: Record<string, string>) {
  const loads = join(await mkdtemp(join(tmpdir(), "media-desk-parts-")), "loads.json");
  const port = await freePort();
  const child: ChildProcess = spawn(
    process.execPath,
    [
      "--import",
      here("fixtures/record-loads.mjs"),
      "--import",
      "../../packages/simulator/cli/typescript-hooks.mjs",
      "src/main.ts",
    ],
    {
      cwd: here(".."),
      env: { PATH: process.env.PATH, ...env, MEDIA_DESK_PORT: String(port), RECORD_LOADS: loads },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout?.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr?.on("data", (chunk) => {
    output += chunk;
  });
  await new Promise<void>((resolve, reject) => {
    const started = () => output.includes('"media-desk-started"') && resolve();
    child.stdout?.on("data", started);
    child.once("exit", () => reject(new Error(`the desk stopped: ${output}`)));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    output: () => output,
    async stop(): Promise<string[]> {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
      return JSON.parse(await readFile(loads, "utf8")) as string[];
    },
  };
}

const PROVIDERS = [
  "@aws-sdk/client-rekognition",
  "@anthropic-ai/sdk",
  "/openai/",
  "@clockgrove/assetgrove-make",
  "@clockgrove/model-gateway",
  "/src/checks.ts",
  "/src/adapters/anthropic.ts",
  "/src/adapters/assetgrove.ts",
  "/src/adapters/judge.ts",
  "/src/adapters/openai.ts",
  "/src/adapters/rekognition.ts",
];

describe("a desk started with drawn pictures alone", () => {
  it("draws, answers plainly that uploads are off, and loads no provider", async () => {
    const answers = JSON.parse(await readFile(here("fixtures/pictures/answers.json"), "utf8")) as {
      ada: unknown[];
    };
    const running = await startDesk({ ...desk, MEDIA_DESK_PARTS: "pictures" });
    try {
      const picture = await fetch(`${running.url}/pictures`, {
        method: "POST",
        headers: { authorization: `Bearer ${await keys.worldPass("picture")}` },
        body: JSON.stringify({ answer: answers.ada[1], before: answers.ada[0] }),
      });
      expect(picture.status).toBe(200);
      expect(((await picture.json()) as { svg: string }).svg).toMatch(/^<svg /u);
      for (const [method, path] of [
        ["POST", "/intake"],
        ["POST", "/upload/intake"],
        ["GET", "/upload"],
        ["POST", "/links"],
        ["POST", "/erase"],
        ["POST", "/appeals"],
        ["GET", "/owner/appeals"],
      ] as const) {
        const answer = await fetch(`${running.url}${path}`, { method });
        expect(answer.status).toBe(503);
        expect(await answer.json()).toEqual({ error: "media-part-off", part: "uploads" });
      }
      // Paintings and strips are making's; a desk without it answers so before it reads the pass.
      for (const path of ["/paintings", "/strips"]) {
        const answer = await fetch(`${running.url}${path}`, { method: "POST", body: "{}" });
        expect(answer.status).toBe(503);
        expect(await answer.json()).toEqual({ error: "media-part-off", part: "making" });
      }
      const counts = await fetch(`${running.url}/owner/counts`, {
        headers: { authorization: `Bearer ${OWNER}` },
      });
      expect(await counts.json()).toMatchObject({ spentMicrousd: 0 });
    } finally {
      const loaded = await running.stop();
      expect(loaded.some((url) => url.endsWith("/src/main.ts"))).toBe(true);
      expect(loaded.filter((url) => PROVIDERS.some((provider) => url.includes(provider)))).toEqual(
        [],
      );
    }
  });

  it("answers pictures off on a desk without them, before it reads the pass", async () => {
    const recorded = await recordedDeps("clear");
    const server = createDeskServer(await createDesk(recorded.deps), {
      ownerToken: OWNER,
      parts: new Set(["uploads", "making"]),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const answer = await fetch(`http://127.0.0.1:${port}/pictures`, {
      method: "POST",
      headers: { authorization: `Bearer ${await recorded.worldPass("picture")}` },
      body: "{}",
    });
    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({ error: "media-part-off", part: "pictures" });
    // Sounds are mixed from the look file as pictures are drawn from it, so they go with pictures.
    const sound = await fetch(`http://127.0.0.1:${port}/sounds`, {
      method: "POST",
      headers: { authorization: `Bearer ${await recorded.worldPass("ambient_sound")}` },
      body: "{}",
    });
    expect(sound.status).toBe(503);
    expect(await sound.json()).toEqual({ error: "media-part-off", part: "pictures" });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
