import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { FrameTooLarge, frameLimit, isJob, jobTimeout, runCheck, runMedia } from "./runner.mjs";

// A separate process per form isolates native crashes and lets the other form finish.
// Keep the runtime's ten second deadline even when the caller disappears.
const freeTimeout = 10_000;
function renderer() {
  let child;
  let digest;
  function stop() {
    child?.kill("SIGKILL");
    child = undefined;
    digest = undefined;
  }
  function start() {
    if (child) return child;
    // standard-1 has 4 GiB. Reserve half for native buffers, paid jobs and the host.
    const worker = fork(new URL("./clockgrove-media", import.meta.url), ["free"], {
      env: {},
      execArgv: ["--max-old-space-size=512"],
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    child = worker;
    worker.once("exit", () => {
      if (child === worker) stop();
    });
    worker.on("error", () => {
      if (child === worker) stop();
    });
    return worker;
  }
  let tail = Promise.resolve();
  async function execute(job, body, art, signal) {
    signal.throwIfAborted();
    const worker = start();
    const result = Promise.withResolvers();
    const fail = () => result.reject(new Error("Free command failed"));
    worker.once("message", result.resolve);
    worker.once("exit", fail);
    worker.once("error", fail);
    signal.addEventListener("abort", fail, { once: true });
    // V8's heap cap excludes native image and sound buffers. Sample Linux RSS during work.
    const monitor = setInterval(async () => {
      try {
        const status = await readFile("/proc/" + worker.pid + "/status", "utf8");
        if (Number(status.match(/VmRSS:\s+(\d+)/)?.[1]) > 1024 * 1024) fail();
      } catch {
        /* exit is observed separately */
      }
    }, 100);
    try {
      worker.send(
        { job, body, assets: art && digest !== art.digest ? art.assets : undefined },
        (error) => {
          if (error) fail();
        },
      );
      const output = await result.promise;
      if (!Buffer.isBuffer(output) || output.length > frameLimit || !output.includes(10))
        throw new Error("Invalid free frame");
      if (art) digest = art.digest;
      return output;
    } catch (error) {
      if (child === worker) stop();
      throw error;
    } finally {
      clearInterval(monitor);
      signal.removeEventListener("abort", fail);
      worker.off("exit", fail);
      worker.off("error", fail);
      worker.off("message", result.resolve);
    }
  }
  return {
    start,
    stop,
    run(...args) {
      const work = tail.then(() => execute(...args));
      tail = work.catch(() => {});
      return work;
    },
  };
}

async function readFrame(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > frameLimit) throw new FrameTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Private to the owning Worker via container.getTcpPort. Never mount on a world route.
export function mediaContainer(gatewayKey) {
  const lanes = { draw: renderer(), sound: renderer() };
  let art;
  const server = host(
    isJob,
    async (job, request, signal, free) => {
      const frame = await readFrame(request);
      if (!free) return runMedia(job, frame, { signal, gatewayKey });
      if (job === "assets") {
        const digest = createHash("sha256").update(frame).digest("hex");
        if (digest !== request.headers.digest) throw new Error("Wrong art");
        art = { digest, assets: JSON.parse(frame.toString()) };
        return Buffer.alloc(0);
      }
      const body = JSON.parse(frame.toString());
      if (body.digest && body.digest !== art?.digest) throw new Error("Missing art");
      for (const lane of Object.values(lanes)) lane.start();
      return lanes[job].run(job, body, body.digest ? art : undefined, signal);
    },
    () => art?.digest,
  );
  server.on("close", () => {
    for (const lane of Object.values(lanes)) lane.stop();
  });
  return server;
}

export function checkContainer(credentials) {
  return host(
    (job) => job === "check",
    async (_, request, signal) => {
      // Keep the socket out of the child pipeline so a rejected upload can still get a response.
      const input = new PassThrough();
      request.once("error", () => input.destroy());
      request.pipe(input);
      try {
        return await runCheck(input, credentials, signal);
      } finally {
        request.unpipe(input);
        input.destroy();
      }
    },
  );
}

function host(accepts, run, installed) {
  let active = 0;
  let busy = false;
  return createServer(async (request, response) => {
    response.setHeader("cache-control", "no-store");
    const finish = (status) => response.writeHead(status).end();
    if (request.method === "GET" && request.url === "/ready") {
      const digest = installed?.();
      if (digest) response.setHeader("digest", digest);
      return finish(204);
    }
    const job = request.url.slice(1);
    const install = installed && request.method === "PUT" && job === "assets";
    const free =
      install ||
      (installed && request.headers["x-free"] === "1" && (job === "draw" || job === "sound"));
    if (!install && (request.method !== "POST" || !accepts(job))) return finish(404);
    // Two turns can each bring two forms. Keep paid and upload admission single-flight.
    if (free ? active >= 4 : busy) {
      // One warm clip deadline, matching the world's retry advice.
      response.setHeader("Retry-After", "5");
      return finish(503);
    }
    if (free) active++;
    else busy = true;
    const controller = new AbortController();
    response.once("close", () => controller.abort());
    const deadline = setTimeout(
      () => {
        controller.abort();
        request.destroy();
      },
      free ? freeTimeout : jobTimeout,
    );
    try {
      const output = await run(job, request, controller.signal, free);
      response.writeHead(200, { "content-type": "application/octet-stream" }).end(output);
    } catch (error) {
      if (!response.destroyed) finish(error instanceof FrameTooLarge ? 413 : 502);
    } finally {
      clearTimeout(deadline);
      if (free) active--;
      else busy = false;
    }
  });
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "check") checkContainer(process.env).listen(8080);
  else if (mode === undefined) mediaContainer(process.env.AI_GATEWAY_API_KEY).listen(8080);
  else throw new Error("Unknown media host mode");
}
