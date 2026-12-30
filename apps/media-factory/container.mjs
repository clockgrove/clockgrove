import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { FrameTooLarge, frameLimit, isJob, jobTimeout, runCheck, runMedia } from "./runner.mjs";

// Private to the owning Worker via container.getTcpPort. Never mount on a world route.
export function mediaContainer(gatewayKey) {
  return host(isJob, async (job, request, signal) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > frameLimit) throw new FrameTooLarge();
      chunks.push(chunk);
    }
    return runMedia(job, Buffer.concat(chunks), { signal, gatewayKey });
  });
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

function host(accepts, run) {
  let busy = false;
  return createServer(async (request, response) => {
    response.setHeader("cache-control", "no-store");
    const finish = (status) => response.writeHead(status).end();
    if (request.method === "GET" && request.url === "/ready") return finish(204);
    const job = request.url.slice(1);
    if (request.method !== "POST" || !accepts(job)) return finish(404);
    if (busy) {
      // One warm clip deadline, matching the world's retry advice.
      response.setHeader("Retry-After", "5");
      return finish(503);
    }
    busy = true;
    const controller = new AbortController();
    response.once("close", () => controller.abort());
    const deadline = setTimeout(() => {
      controller.abort();
      request.destroy();
    }, jobTimeout);
    try {
      const output = await run(job, request, controller.signal);
      response.writeHead(200, { "content-type": "application/octet-stream" }).end(output);
    } catch (error) {
      if (!response.destroyed) finish(error instanceof FrameTooLarge ? 413 : 502);
    } finally {
      clearTimeout(deadline);
      busy = false;
    }
  });
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "check") checkContainer(process.env).listen(8080);
  else if (mode === undefined) mediaContainer(process.env.AI_GATEWAY_API_KEY).listen(8080);
  else throw new Error("Unknown media host mode");
}
