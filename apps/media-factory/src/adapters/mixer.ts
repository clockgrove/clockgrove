import { Worker } from "node:worker_threads";
import { MIXES_AT_ONCE } from "../picture/sounds.js";
import type { Mixer } from "../ports.js";

export type AudioJob =
  | { kind: "mix"; parts: Parameters<Mixer["mix"]>[0]; files: Parameters<Mixer["mix"]>[1] }
  | { kind: "cut"; bytes: Uint8Array; seconds: number }
  | { kind: "seconds"; bytes: Uint8Array };

/** One worker per occupied slot, reused so the encoder stays warm between turns. */
export function assetgroveMixer(): Mixer {
  const idle = new Set<Worker>();
  let count = 0;

  function start() {
    if (count >= MIXES_AT_ONCE) throw new Error("Mixer busy");
    const hooks = new URL(
      "../../../../packages/client/conformance/typescript-hooks.mjs",
      import.meta.url,
    );
    const worker = new Worker(new URL("./mix-worker.ts", import.meta.url), {
      execArgv: ["--import", hooks.href],
    });
    count++;
    worker.once("exit", () => {
      idle.delete(worker);
      count--;
    });
    return worker;
  }

  async function run<T>(job: AudioJob, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const worker = idle.values().next().value ?? start();
    idle.delete(worker);
    worker.ref();
    const reply = Promise.withResolvers<{ value: T } | { error: Error }>();
    const exit = () => reply.reject(new Error("Mixer stopped"));
    const abort = () => reply.reject(signal.reason);
    worker.once("message", reply.resolve);
    worker.once("error", reply.reject);
    worker.once("exit", exit);
    signal.addEventListener("abort", abort, { once: true });
    let result;
    try {
      worker.postMessage(job);
      result = await reply.promise;
    } catch (error) {
      // Hold the slot through exit, even on a timeout or a failed structured clone.
      await worker.terminate();
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
      worker.off("message", reply.resolve);
      worker.off("error", reply.reject);
      worker.off("exit", exit);
    }
    idle.add(worker);
    worker.unref();
    if ("error" in result) throw result.error;
    return result.value;
  }
  return {
    mix: (parts, files, { signal }) => run({ kind: "mix", parts, files }, signal),
    seconds: (bytes, { signal }) => run({ kind: "seconds", bytes }, signal),
    cut: (bytes, seconds, { signal }) => run({ kind: "cut", bytes, seconds }, signal),
  };
}
