import { parentPort } from "node:worker_threads";
import { localMixer } from "./assetgrove.js";
import type { AudioJob } from "./mixer.js";

const mixer = localMixer();
const port = parentPort;
if (!port) throw new Error("Mixer needs a worker port");
port.on("message", async (job: AudioJob) => {
  // Cancellation terminates this worker even during synchronous encoding.
  const options = { signal: new AbortController().signal };
  try {
    const value =
      job.kind === "mix"
        ? await mixer.mix(job.parts, job.files, options)
        : job.kind === "cut"
          ? await mixer.cut(job.bytes, job.seconds, options)
          : await mixer.seconds(job.bytes, options);
    port.postMessage({ value });
  } catch (error) {
    port.postMessage({ error: error instanceof Error ? error : new Error(String(error)) });
  }
});
