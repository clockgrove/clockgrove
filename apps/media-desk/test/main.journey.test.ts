import type { AddressInfo } from "node:net";
import { openBlobStore } from "@clockgrove/grovestore";
import { exportJWK, generateKeyPair } from "jose";
import { describe, expect, it, vi } from "vitest";
import { ConfigError, erasesForGood, readConfig, startDesk } from "../src/main.js";

import { recordedDeps } from "./recorded.js";

const OWNER = "an-owner-token-long-enough";
/** A stand-in credential, made from its setting's name. */
const fake = (name: string) => `fake-${name.toLowerCase()}`;

async function environment(): Promise<Record<string, string>> {
  const world = await generateKeyPair("EdDSA", { extractable: true });
  const desk = await generateKeyPair("EdDSA", { extractable: true });
  return {
    MEDIA_DESK_PARTS: "pictures,uploads",
    MEDIA_DESK_HOLD_URI: "s3://owner-bucket/media-desk/hold?region=eu-west-1",
    MEDIA_DESK_KEEP_URI: "s3://owner-bucket/media-desk/kept?region=eu-west-1",
    MEDIA_DESK_STORE_ACCESS_KEY_ID: fake("MEDIA_DESK_STORE_ACCESS_KEY_ID"),
    MEDIA_DESK_STORE_SECRET_ACCESS_KEY: fake("MEDIA_DESK_STORE_SECRET_ACCESS_KEY"),
    MEDIA_DESK_WORLD: "wickerfold",
    MEDIA_DESK_WORLD_PUBLIC_JWK: JSON.stringify(await exportJWK(world.publicKey)),
    MEDIA_DESK_PRIVATE_JWK: JSON.stringify(await exportJWK(desk.privateKey)),
    MEDIA_DESK_OWNER_TOKEN: OWNER,
    MEDIA_DESK_BUDGET_MICROUSD: "5000000",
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
    AI_GATEWAY_API_KEY: fake("AI_GATEWAY_API_KEY"),
    MEDIA_DESK_JUDGE_MODEL: "anthropic/claude-haiku-5.5",
    MEDIA_DESK_JUDGE_PRICE_USD_PER_MTOK: JSON.stringify({ input: 1, output: 5 }),
  };
}

const complete = await environment();

describe("the desk's configuration is checked before it starts", () => {
  it("owner photo setting defaults off and warns only on opt-in", async () => {
    const world = await recordedDeps("clear");
    const warning = vi.spyOn(console, "warn");
    try {
      for (const enabled of [false, true]) {
        const config = readConfig({
          ...complete,
          MEDIA_DESK_WORLD_PUBLIC_JWK: JSON.stringify(world.worldKey),
          ...(enabled ? { MEDIA_DESK_ALLOW_UNMATCHED_PHOTOS: "true" } : {}),
        });
        const running = await startDesk({ ...config, port: 0 });
        try {
          expect(warning).toHaveBeenCalledTimes(enabled ? 1 : 0);
          if (enabled)
            expect(warning).toHaveBeenCalledWith(
              expect.stringContaining(
                "Known illegal images are not matched. If you learn of one, you must report it.",
              ),
            );
          const { port } = running.server.address() as AddressInfo;
          const token = await world.worldTicket({ kind: "photo", mode: "open" });
          const response = await fetch(`http://127.0.0.1:${port}/intake`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}` },
            body: new Uint8Array(64),
          });
          expect(response.status).toBe(enabled ? 415 : 503);
          expect(await response.json()).toEqual({
            error: "media-refused",
            category: enabled ? "unsupported-type" : "photos-off",
            reason: expect.any(String),
          });
        } finally {
          await running.stop();
        }
      }
    } finally {
      warning.mockRestore();
    }
  });

  it("reads a complete environment, with the transcription billing it declares", async () => {
    const config = readConfig(await environment());
    expect(config.uploads?.transcribe.billing).toEqual({
      kind: "duration",
      microusdPerMinute: 6000,
    });
    expect(config.budgetMicrousd).toBe(5_000_000);
    expect(config.port).toBe(8080);
  });

  it("turns making on only when set, and refuses to start with the painter as reader", () => {
    expect(readConfig(complete).making).toBeUndefined();
    const route = (model: string) => ({ model, maxMicrousd: 50_000 });
    const making = (reader: object) =>
      readConfig({
        ...complete,
        MEDIA_DESK_PARTS: "uploads,making",
        MEDIA_DESK_MAKING: JSON.stringify({
          painter: route("openai/gpt-image-2.6-sunburst"),
          sound: route("elevenlabs/eleven-text-to-sound-v3"),
          reader,
        }),
      }).making;
    expect(making({ maxMicrousd: 20_000 })?.reader).toEqual({
      model: "google/gemini-3-flash",
      maxCostMicrousd: 20_000,
    });
    expect(() => making(route("openai/gpt-image-2.6-sunburst"))).toThrow(/different model/);
  });

  it("refuses a missing or empty secret, naming it and never its value", async () => {
    const env = await environment();
    const error = (() => {
      try {
        readConfig({ ...env, OPENAI_API_KEY: " ".repeat(2), AWS_SECRET_ACCESS_KEY: undefined });
      } catch (thrown) {
        return thrown as Error;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(ConfigError);
    expect(error?.message).toBe(
      "Missing or empty: AWS_SECRET_ACCESS_KEY (uploads), OPENAI_API_KEY (uploads)",
    );
  });

  it.each([
    ["MEDIA_DESK_TRANSCRIBE_BILLING", JSON.stringify({ microusdPerMinute: 6000 })],
    ["MEDIA_DESK_TRANSCRIBE_BILLING", JSON.stringify({ kind: "tokens", inputMicrousdPerToken: 1 })],
    [
      "MEDIA_DESK_TRANSCRIBE_BILLING",
      JSON.stringify({ kind: "duration", microusdPerMinute: 1, maxRetries: 3 }),
    ],
    ["MEDIA_DESK_BUDGET_MICROUSD", "Infinity"],
    ["MEDIA_DESK_KEEP_URI", "s3://owner-bucket/media-desk/hold?region=eu-west-1"],
    // GroveStore reads these as the holding place itself, or a place inside it or around it.
    ["MEDIA_DESK_KEEP_URI", "s3://owner-bucket/media-desk/hold/?region=eu-west-1"],
    ["MEDIA_DESK_KEEP_URI", "s3://owner-bucket//media-desk/hold?region=us-east-1"],
    ["MEDIA_DESK_KEEP_URI", "s3://owner-bucket/media-desk/hold/kept?region=eu-west-1"],
    ["MEDIA_DESK_KEEP_URI", "s3://owner-bucket/media-desk?region=eu-west-1"],
    ["MEDIA_DESK_OWNER_TOKEN", "short"],
    ["MEDIA_DESK_WORLD_URL", "http://world.example"],
    [
      "MEDIA_DESK_DESCRIBE_PRICE",
      JSON.stringify({ inputMicrousdPerToken: 1, outputMicrousdPerToken: 5, client: "x" }),
    ],
  ])("refuses %s = %s", (name, value) => {
    expect(() => readConfig({ ...complete, [name]: value })).toThrow(ConfigError);
  });

  it("refuses a world key that holds a private part, and a desk key that lacks one", async () => {
    const env = await environment();
    expect(() =>
      readConfig({ ...env, MEDIA_DESK_WORLD_PUBLIC_JWK: env.MEDIA_DESK_PRIVATE_JWK as string }),
    ).toThrow("MEDIA_DESK_WORLD_PUBLIC_JWK must not hold the private part");
    expect(() =>
      readConfig({ ...env, MEDIA_DESK_PRIVATE_JWK: env.MEDIA_DESK_WORLD_PUBLIC_JWK as string }),
    ).toThrow("MEDIA_DESK_PRIVATE_JWK holds the private part");
  });

  it("uses only stores where an erase removes the file for good", () => {
    expect(erasesForGood({ scheme: "s3", versioning: "off" })).toBe(true);
    expect(erasesForGood({ scheme: "file" })).toBe(true);
    expect(erasesForGood({ scheme: "memory" })).toBe(true);
    // A versioned bucket keeps each erased file as an older version; one that can't say is refused.
    expect(erasesForGood({ scheme: "s3", versioning: "on" })).toBe(false);
    expect(erasesForGood({ scheme: "s3", versioning: "unknown" })).toBe(false);
    expect(erasesForGood({ scheme: "s3" })).toBe(false);
    expect(erasesForGood({ scheme: "file", versioning: "on" })).toBe(false);
  });

  it("composes the desk offline and serves the owner's counts", async () => {
    const config = { ...readConfig(await environment()), port: 0 };
    const running = await startDesk(config, {
      hold: await openBlobStore("memory:hold"),
      kept: await openBlobStore("memory:kept"),
    });
    const { port } = running.server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/owner/counts`, {
      headers: { authorization: `Bearer ${OWNER}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      held: 0,
      passed: 0,
      spentMicrousd: 0,
      budgetMicrousd: 5_000_000,
    });
    await running.stop();
  });
});
