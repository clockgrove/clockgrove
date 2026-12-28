import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const command = fileURLToPath(new URL("./clockgrove-media", import.meta.url));
// Room for six MAX_SHOWN_BYTES panels plus metadata, without unbounded buffering.
export const frameLimit = 32 * 1024 * 1024;
// RADIO_DEADLINE_MS plus the same ten seconds of overhead as the radio client.
export const jobTimeout = 190_000;
export const isJob = (job) => job === "draw" || job === "paint" || job === "sound";

export function watchReady(child, ready) {
  if (!ready) return;
  const lines = createInterface({ input: child.stderr });
  function onLine(line) {
    if (line !== "READY") return;
    lines.off("line", onLine);
    ready();
  }
  lines.on("line", onLine);
}

/**
 * Trusted world input only. Return the complete command frame, never a partial bill.
 * @param {string} job
 * @param {Buffer} frame
 * @param {{signal?: AbortSignal, gatewayKey?: string, ready?: () => void}} [options]
 * @returns {Promise<Buffer>}
 */
export async function runMedia(job, frame, { signal, gatewayKey, ready } = {}) {
  if (!isJob(job) || !Buffer.isBuffer(frame) || frame.length > frameLimit)
    throw new Error("Invalid media job");
  signal?.throwIfAborted();
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  if (ready) env.CLOCKGROVE_MEDIA_READY = "1";
  if (job !== "draw" && gatewayKey) env.AI_GATEWAY_API_KEY = gatewayKey;
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [command, job],
      {
        env,
        encoding: "buffer",
        timeout: jobTimeout,
        maxBuffer: frameLimit,
        killSignal: "SIGKILL",
        ...(signal && { signal }),
      },
      (error, stdout) => {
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
    child.stdin.end(frame);
  });
}
