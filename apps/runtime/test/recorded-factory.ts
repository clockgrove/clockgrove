import { execFile } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { onTestFinished } from "vitest";
// @ts-expect-error -- repository-local Node runner has no declarations.
import { watchReady } from "../../media-factory/runner.mjs";
// @ts-expect-error -- repository-local command fixtures have no declarations.
import { art, files, ink } from "../../media-factory/test/fixture.mjs";
import { RADIO, tone } from "../../media-factory/test/radio-fixtures.js";
import type { LocalWorldOptions } from "../local/world.js";
import type { Body } from "./lighthouse-world.js";

export { art };

export function recordedFactory({
  radio = RADIO,
  readings,
  allowance = 2000000,
  limit = 100000,
  clips = false,
}: {
  radio?: object;
  readings?: string[];
  allowance?: number;
  limit?: number;
  clips?: boolean;
} = {}) {
  const inputs: Body[] = [];
  const results: Body[] = [];
  const mixes: Body[] = [];
  const base = new URL("../../media-factory/", import.meta.url);
  const making = {
    painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 80000 },
    reader: { maxMicrousd: 26000 },
    sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 20000 },
    speech: { maxMicrousd: 5000 },
    check: { maxMicrousd: 20000 },
  };
  // One slot per world. Keep the encoder warm across the recorded radio turns in this test.
  let worker: Worker | undefined;
  onTestFinished(async () => {
    await worker?.terminate();
  });
  function record(output: Buffer) {
    results.push(JSON.parse(output.toString("utf8", 0, output.indexOf(10))));
    return output;
  }
  const mediaCommand: NonNullable<LocalWorldOptions["mediaCommand"]> = async (
    verb,
    input,
    options,
  ) => {
    const body = JSON.parse(input.toString());
    inputs.push(body);
    if (verb === "sound" && body.kind === "play") {
      worker ??= new Worker(new URL("test/recorded-radio.mjs", base), {
        execArgv: [],
        env: { RECORDING: "lighthouse", AI_GATEWAY_API_KEY: options.gatewayKey },
        stderr: true,
      });
      const reply = once(worker, "message", { signal: options.signal });
      worker.postMessage(input);
      const [result] = await reply;
      mixes.push(...result.mixes);
      return record(Buffer.from(result.frame));
    }
    const result = promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("clockgrove-media", base)), verb],
      {
        env: {
          ...(options.ready && { CLOCKGROVE_MEDIA_READY: "1" }),
          NODE_OPTIONS: "--import=" + new URL("test/preload.mjs", base).href,
          RECORDING: "lighthouse",
          AI_GATEWAY_API_KEY: options.gatewayKey,
          ...(verb === "paint" &&
            readings && {
              READINGS: JSON.stringify(
                readings.splice(0, 1 + (inputs.at(-1)?.panels?.length ?? 1)),
              ),
            }),
        },
        encoding: "buffer",
        signal: options.signal,
        killSignal: "SIGKILL",
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    watchReady(result.child, options.ready);
    result.child.stdin!.on("error", () => result.child.kill("SIGKILL")).end(input);
    const { stdout } = await result;
    return record(stdout);
  };
  const sounds = Object.fromEntries(
    ["dark", "daylight", "illuminated"].map((light) => ["light." + light, "place.wav"]),
  );

  const factory = {
    mediaCommand,
    spendCapMicrousd: allowance,
    mediaFactory: {
      look: { ...ink, radio, ...(clips && { sounds }) },
      files: {
        ...files,
        ...(clips && { "place.wav": Buffer.from(tone(10, 300)).toString("base64") }),
      },
      paid: { allowanceMicrousd: allowance, limitMicrousd: limit, making },
    },
  };
  return { factory, inputs, results, mixes };
}
