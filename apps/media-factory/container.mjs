import { createServer } from "node:http";
import { frameLimit, isJob, jobTimeout, runMedia } from "./runner.mjs";

// Private to the owning Worker via container.getTcpPort. Never mount on a world route.
export function mediaContainer(gatewayKey) {
  let busy = false;
  return createServer(async (request, response) => {
    response.setHeader("cache-control", "no-store");
    const finish = (status) => response.writeHead(status).end();
    if (request.method === "GET" && request.url === "/ready") return finish(204);
    const job = request.url.slice(1);
    if (request.method !== "POST" || !isJob(job)) return finish(404);
    if (busy) return finish(503);
    busy = true;
    const controller = new AbortController();
    response.once("close", () => controller.abort());
    const deadline = setTimeout(() => {
      controller.abort();
      request.destroy();
    }, jobTimeout);
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > frameLimit) return finish(413);
        chunks.push(chunk);
      }
      const output = await runMedia(job, Buffer.concat(chunks), {
        signal: controller.signal,
        gatewayKey,
      });
      response.writeHead(200, { "content-type": "application/octet-stream" }).end(output);
    } catch {
      if (!response.destroyed) finish(502);
    } finally {
      clearTimeout(deadline);
      busy = false;
    }
  });
}

if (import.meta.main) mediaContainer(process.env.AI_GATEWAY_API_KEY).listen(8080);
