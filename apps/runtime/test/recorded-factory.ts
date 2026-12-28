import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { RADIO, tone } from "../../media-desk/test/radio-desk.js";
// @ts-expect-error -- repository-local Node runner has no declarations.
import { watchReady } from "../../media-factory/runner.mjs";
// @ts-expect-error -- repository-local command fixtures have no declarations.
import { files, ink } from "../../media-factory/test/fixture.mjs";
import type { LocalWorldOptions } from "../local/world.js";
import type { Body } from "./lighthouse-world.js";

export function recordedFactory({
  radio = RADIO,
  readings,
  allowance = 2000000,
  clips = false,
}: {
  radio?: object;
  readings?: string[];
  allowance?: number;
  clips?: boolean;
} = {}) {
  const inputs: Body[] = [];
  const results: Body[] = [];
  const mixes: Body[] = [];
  const base = new URL("../../media-factory/", import.meta.url);
  const making = {
    painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 60000 },
    reader: { maxMicrousd: 5000 },
    sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 20000 },
    speech: { maxMicrousd: 5000 },
    check: { maxMicrousd: 544 },
  };
  const mediaCommand: NonNullable<LocalWorldOptions["mediaCommand"]> = async (
    verb,
    input,
    options,
  ) => {
    inputs.push(JSON.parse(input.toString()));
    const result = promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("clockgrove-media", base)), verb],
      {
        env: {
          ...(options.ready && { CLOCKGROVE_MEDIA_READY: "1" }),
          NODE_OPTIONS: "--import=" + new URL("test/preload.mjs", base).href,
          RECORDING: "lighthouse",
          AI_GATEWAY_API_KEY: options.gatewayKey,
          ...(verb === "paint" && readings && { READINGS: JSON.stringify(readings.splice(0, 2)) }),
        },
        encoding: "buffer",
        signal: options.signal,
        killSignal: "SIGKILL",
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    watchReady(result.child, options.ready);
    result.child.stdin!.on("error", () => result.child.kill("SIGKILL")).end(input);
    const { stdout, stderr } = await result;
    for (const line of stderr.toString().split("\n"))
      if (line.startsWith("MIX ")) mixes.push(...JSON.parse(line.slice(4)));
    results.push(JSON.parse(stdout.toString("utf8", 0, stdout.indexOf(10))));
    return stdout;
  };
  const sounds = Object.fromEntries(
    ["dark", "daylight", "lantern"].map((light) => ["light." + light, "place.wav"]),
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
      paid: { allowanceMicrousd: allowance, limitMicrousd: 100000, making },
    },
  };
  return { factory, inputs, results, mixes };
}
