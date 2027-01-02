import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const scope = new AsyncLocalStorage();

// Cancellation remains cooperative in the owner; child process groups are forcibly settled.
export async function withSubprocessDeadline(operation, timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error("positive finite owner deadline required");
  const controller = new AbortController();
  const inherited = scope.getStore();
  const signal = inherited ? AbortSignal.any([inherited, controller.signal]) : controller.signal;
  const cancel = () => controller.abort(new Error("owned operation interrupted"));
  const timer = setTimeout(
    () => controller.abort(new Error("owned operation timed out")),
    timeoutMs,
  );
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  try {
    return await scope.run(signal, operation);
  } finally {
    clearTimeout(timer);
    process.removeListener("SIGTERM", cancel);
    process.removeListener("SIGINT", cancel);
  }
}

export function withoutSubprocessCancellation(operation) {
  return scope.run(undefined, operation);
}

// Return observations only after pipes and the directly owned child have closed. On the deadline,
// `stopSignal` goes to the child's process group, then SIGKILL after `killGraceMs`; `timedOut`
// says the deadline, not an abort or the output cap, stopped it. `echo` writes each chunk of the
// child's output to this process's own stream as it arrives and returns only the last `echoTail`
// characters of each stream, so a long child is followed live and its stderr can name its failure
// (`inherit` returns no output). Like `inherit`, echoed output keeps no more than that tail in
// memory and is not counted against `maxBuffer`.
// With `tee`, accepted output is also forwarded as it arrives, retaining normal capture and size limits.
/** @param {{cwd?: string, env?: NodeJS.ProcessEnv, input?: string | Buffer, inherit?: boolean, echo?: boolean, tee?: boolean, echoTail?: number, timeoutMs?: number, killGraceMs?: number, maxBuffer?: number, signal?: AbortSignal, stopSignal?: NodeJS.Signals}} options */
export async function ownedSubprocess(executable, args, options = {}) {
  const {
    cwd,
    env = process.env,
    input,
    inherit = false,
    echo = false,
    tee = false,
    echoTail = 16 * 1024,
    timeoutMs = 30_000,
    killGraceMs = 1_000,
    maxBuffer = 128 * 1024 * 1024,
    signal = scope.getStore(),
    stopSignal = "SIGTERM",
  } = options;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error("positive finite subprocess deadline required");
  if (!Number.isSafeInteger(killGraceMs) || killGraceMs < 0)
    throw new Error("finite subprocess termination grace required");
  if (signal?.aborted)
    return { status: null, signal: null, error: failure("ETIMEDOUT"), stdout: "", stderr: "" };
  return await new Promise((resolve) => {
    const child = spawn(executable, args, {
      cwd,
      env,
      detached: process.platform !== "win32",
      stdio: [
        input === undefined ? "ignore" : "pipe",
        inherit ? "inherit" : "pipe",
        inherit ? "inherit" : "pipe",
      ],
    });
    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let error;
    let escalation;
    let timedOut = false;
    const kill = (signalName) => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") child.kill(signalName);
        else process.kill(-child.pid, signalName);
      } catch (cause) {
        if (/** @type {NodeJS.ErrnoException} */ (cause).code !== "ESRCH") error ??= cause;
      }
    };
    const cancel = (code = "ETIMEDOUT") => {
      if (escalation !== undefined) return;
      error ??= failure(code);
      kill(stopSignal);
      escalation = setTimeout(() => kill("SIGKILL"), killGraceMs);
    };
    const aborted = () => cancel();
    const timer = setTimeout(() => {
      timedOut = escalation === undefined;
      cancel();
    }, timeoutMs);
    signal?.addEventListener("abort", aborted, { once: true });
    if (signal?.aborted) cancel();
    const collect = (stream, append) => {
      stream?.setEncoding("utf8").on("data", (chunk) => {
        if (echo) return append(chunk);
        bytes += Buffer.byteLength(chunk);
        if (bytes > maxBuffer) cancel("ENOBUFS");
        else append(chunk);
      });
    };
    // An echoed stream is already in this process's log; keep a bounded tail of it, trimmed once
    // it doubles so a long session costs amortized constant work per chunk.
    const tail = (kept) => (echo && kept.length > 2 * echoTail ? kept.slice(-echoTail) : kept);
    collect(child.stdout, (chunk) => {
      stdout = tail(stdout + chunk);
      if (echo || tee) process.stdout.write(chunk);
    });
    collect(child.stderr, (chunk) => {
      stderr = tail(stderr + chunk);
      if (echo || tee) process.stderr.write(chunk);
    });
    child.on("error", (cause) => {
      error ??= cause;
    });
    child.stdin?.on("error", (cause) => {
      if (/** @type {NodeJS.ErrnoException} */ (cause).code !== "EPIPE") error ??= cause;
    });
    child.on("close", async (status, childSignal) => {
      clearTimeout(timer);
      clearTimeout(escalation);
      signal?.removeEventListener("abort", aborted);
      // Even a cooperative leader can leave descendants after closing its own pipes.
      kill("SIGKILL");
      try {
        await settleProcessGroup(child.pid);
      } catch (cause) {
        error ??= cause;
      }
      resolve({
        status: typeof status === "number" && status >= 0 ? status : null,
        signal: childSignal,
        error,
        timedOut,
        stdout: echo ? stdout.slice(-echoTail) : stdout,
        stderr: echo ? stderr.slice(-echoTail) : stderr,
      });
    });
    if (input !== undefined) /** @type {import("node:stream").Writable} */ (child.stdin).end(input);
  });
}

async function settleProcessGroup(group) {
  if (!group || process.platform === "win32") return;
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      process.kill(-group, 0);
    } catch (error) {
      if (error.code === "ESRCH") return;
      throw error;
    }
    // Reparented zombies have ceased execution; their host reaper owns removal.
    const states = await Promise.all(
      (await readdir("/proc"))
        .filter((name) => /^\d+$/u.test(name))
        .map(async (name) => {
          const stat = await readFile(`/proc/${name}/stat`, "utf8").catch((error) => {
            if (error.code === "ENOENT" || error.code === "ESRCH") return "";
            throw error;
          });
          const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          return Number(fields[2]) === group && fields[0] !== "Z";
        }),
    );
    if (!states.some(Boolean)) return;
    if (Date.now() >= deadline) throw failure("ETIMEDOUT");
    await delay(10);
  }
}

function failure(code) {
  return Object.assign(new Error(`owned subprocess failed: ${code}`), { code });
}
