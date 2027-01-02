import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { isReadable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const command = fileURLToPath(new URL("./clockgrove-media", import.meta.url));
// Room for six MAX_SHOWN_BYTES panels plus metadata, without unbounded buffering.
export const frameLimit = 32 * 1024 * 1024;
// RADIO_DEADLINE_MS plus the same ten seconds of overhead as the radio client.
export const jobTimeout = 190_000;
// A child can write arbitrary stderr. Forward only fixed painting diagnostics.
const fact = "form|light|lit|pieces|kind|words|states|holder|number|sample";
const value =
  "valid|unexpected|missing|known|cant-tell|true|false|daylight|illuminated|dark|place|way|thing|person|absent|present|different|-?[0-9]+";
const refusal = new RegExp(
  `^clockgrove-media: painting refused fact=(?:${fact}) expected=(?:${value}) read=(?:${value})$`,
  "u",
);

/** @param {string} job */
export const isJob = (job) => job === "draw" || job === "paint" || job === "sound";

/**
 * @param {import("node:child_process").ChildProcess} child
 * @param {(() => void) | undefined} ready
 */
export function watchReady(child, ready) {
  if (!ready || !child.stderr) return;
  const lines = createInterface({ input: child.stderr });
  /** @param {string} line */
  const onLine = (line) => {
    if (line !== "READY") return;
    lines.off("line", onLine);
    ready();
  };
  lines.on("line", onLine);
}

/**
 * Trusted world input only. Return the complete command frame, never a partial bill.
 * @param {string} job
 * @param {Buffer} frame
 * @param {{executable?: string, signal?: AbortSignal, gatewayKey?: string, ready?: () => void}} [options]
 * @returns {Promise<Buffer>}
 */
export async function runMedia(job, frame, { signal, gatewayKey, ready, executable } = {}) {
  if (!isJob(job) || !Buffer.isBuffer(frame) || frame.length > frameLimit)
    throw new Error("Invalid media job");
  signal?.throwIfAborted();
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  if (ready) env.CLOCKGROVE_MEDIA_READY = "1";
  if (job !== "draw" && gatewayKey) env.AI_GATEWAY_API_KEY = gatewayKey;
  return execute(job, frame, env, signal, ready, executable);
}

/** @param {object} assets @param {string} executable */
export async function validateMediaAssets(assets, executable) {
  const frame = Buffer.from(JSON.stringify(assets) + "\n");
  const result = await execute("validate-assets", frame, {}, undefined, undefined, executable);
  const answer = JSON.parse(result.toString());
  if (answer.valid !== true) throw new Error(answer.reason ?? "Media validation failed");
}

export class FrameTooLarge extends Error {}

/**
 * Only the world supplies the first line. Pipe the opaque upload after it.
 * @param {import("node:stream").Readable} input
 * @param {NodeJS.ProcessEnv} credentials
 * @param {AbortSignal} signal
 * @param {string} [executable]
 * @returns {Promise<Buffer>}
 */
export async function runCheck(input, credentials, signal, executable) {
  signal.throwIfAborted();
  if (!isReadable(input)) throw new Error("Media input unavailable");
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const key of [
    "AI_GATEWAY_API_KEY",
    "ANTHROPIC_API_KEY",
    "AWS_ACCESS_KEY_ID",
    "AWS_REGION",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
  ]) {
    if (credentials[key]) env[key] = credentials[key];
  }
  return execute("check", input, env, signal, undefined, executable);
}

/**
 * @param {string} job
 * @param {Buffer | import("node:stream").Readable} frame
 * @param {NodeJS.ProcessEnv} env
 * @param {AbortSignal | undefined} signal
 * @param {(() => void) | undefined} ready
 * @param {string} [executable]
 * @returns {Promise<Buffer>}
 */
function execute(job, frame, env, signal, ready, executable = command) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [executable, job],
      {
        env,
        encoding: "buffer",
        timeout: jobTimeout,
        maxBuffer: frameLimit,
        killSignal: "SIGKILL",
        ...(signal && { signal }),
      },
      (error, stdout, stderr) => {
        if (job === "paint") {
          for (const line of stderr.toString().split("\n")) {
            if (refusal.test(line)) console.error(line);
          }
        }
        // execFile's error can include stderr or a partial answer.
        if (error || !stdout.includes(10)) reject(new Error("Media command failed"));
        else resolve(stdout);
      },
    );
    watchReady(child, ready);
    if (!child.stdin) {
      child.kill("SIGKILL");
      reject(new Error("Media command input unavailable"));
      return;
    }
    // A child that exits before reading its input also reports a broken pipe.
    child.stdin.on("error", () => child.kill("SIGKILL"));
    if (Buffer.isBuffer(frame)) {
      child.stdin.end(frame);
      return;
    }
    let size = 0;
    const bound = new Transform({
      transform(chunk, _, done) {
        size += chunk.length;
        if (size > frameLimit) done(new FrameTooLarge());
        else done(null, chunk);
      },
    });
    pipeline(frame, bound, child.stdin, { signal }).catch((error) => {
      reject(error instanceof FrameTooLarge ? error : new Error("Media command failed"));
      child.kill("SIGKILL");
    });
  });
}
