import { Readable } from "node:stream";
// @ts-expect-error -- repository-local Node runner has no declarations.
import { frameLimit, isJob, jobTimeout, runCheck, runMedia } from "../../media-factory/runner.mjs";
import { mediaRetrySeconds } from "../src/world-media.js";
import type { localSpend } from "./spend.js";

type Command = (
  job: string,
  input: Buffer,
  options: { signal: AbortSignal; gatewayKey?: string; ready?: () => void },
) => Promise<Buffer>;

/** Private service binding, never a player route. One slot, as in the container. */
export function localMedia(
  account?: { key: string; spend: ReturnType<typeof localSpend> },
  command: Command = runMedia,
) {
  let busy = false;
  return async (request: Request): Promise<Response> => {
    const job = new URL(request.url).pathname.slice(1);
    const refuse = (status: number) => new Response(null, { status });
    if (request.method !== "POST" || !isJob(job)) return refuse(404);
    if (busy)
      return new Response(null, {
        status: 503,
        headers: { "Retry-After": String(mediaRetrySeconds) },
      });
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(jobTimeout)]);
    const deadline = new AbortController();
    let streaming = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function release() {
      clearTimeout(timer);
      busy = false;
    }
    busy = true;
    try {
      const reader = request.body
        ?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal })
        .getReader();
      if (!reader) return refuse(400);
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > frameLimit) {
          await reader.cancel();
          return refuse(413);
        }
        chunks.push(value);
      }
      const frame = Buffer.concat(chunks);
      if (frame.indexOf(10) !== size - 1 || !size) return refuse(400);
      const input = JSON.parse(frame.toString());
      const paid = job === "paint" || (job === "sound" && input.making !== undefined);
      signal.throwIfAborted();
      const settle = paid ? account?.spend.reserveMedia(input.limitMicrousd) : undefined;
      if (paid && !settle) return refuse(402);
      // The free command's work once its modules and input are loaded. Decision: 5 s, half of the 10 s
      // a turn waits per form, because mixing a clip takes about 1 s and passed 2 s on a busy host.
      // Paid work continues to settlement even after the turn has answered.
      const commandSignal = paid ? signal : AbortSignal.any([signal, deadline.signal]);
      const running = command(job, frame, {
        signal: commandSignal,
        ...(!paid && {
          ready: () => {
            timer ??= setTimeout(() => deadline.abort(), 5000);
          },
        }),
        ...(paid && account && { gatewayKey: account.key }),
      });
      const result = paid
        ? running
        : Promise.race([
            running,
            new Promise<never>((_, reject) => {
              commandSignal.throwIfAborted();
              commandSignal.addEventListener("abort", () => reject(commandSignal.reason), {
                once: true,
              });
            }),
          ]);
      const headers = { "content-type": "application/octet-stream", "cache-control": "no-store" };
      // Direct private games can receive headers before the command starts.
      // The Worker bridge buffers the body, so it uses the completed response below.
      if (!paid && request.headers.get("Prefer") === "respond-async") {
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              controller.enqueue(new Uint8Array(await result));
              controller.close();
            } catch (error) {
              if (cancelled) return;
              if (deadline.signal.aborted) controller.close();
              else controller.error(error);
            } finally {
              release();
            }
          },
          cancel() {
            cancelled = true;
            deadline.abort();
          },
        });
        streaming = true;
        return new Response(body, { headers });
      }
      const output = await result;
      const end = output.indexOf(10);
      if (end < 0) return refuse(502);
      if (settle) settle(JSON.parse(output.toString("utf8", 0, end)).spentMicrousd);
      return new Response(new Uint8Array(output), { headers });
    } catch {
      // Once admitted, a lost or unreadable bill leaves the full charge in place.
      return refuse(deadline.signal.aborted ? 504 : 502);
    } finally {
      if (!streaming) release();
    }
  };
}

/** One independent process slot for the local world's player files. */
export function localCheck(
  credentials: NodeJS.ProcessEnv,
  account?: { key: string; reserve(): ReturnType<ReturnType<typeof localSpend>["reserveMedia"]> },
  executable?: string,
) {
  let busy = false;
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/check")
      return new Response(null, { status: 404 });
    if (!request.body) return new Response(null, { status: 400 });
    if (busy) return new Response(null, { status: 503 });
    const settle = account?.reserve();
    if (account && !settle) return new Response(null, { status: 402 });
    busy = true;
    let input: Readable | undefined;
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(jobTimeout)]);
      input = Readable.fromWeb(
        request.body as import("node:stream/web").ReadableStream<Uint8Array>,
      );
      const output = await runCheck(
        input,
        { ...credentials, AI_GATEWAY_API_KEY: account?.key },
        signal,
        executable,
      );
      const end = output.indexOf(10);
      if (settle && end > 0) settle(JSON.parse(output.toString("utf8", 0, end)).spentMicrousd);
      return new Response(new Uint8Array(output), { headers: { "cache-control": "no-store" } });
    } catch {
      if (!input?.readableEnded) settle?.(0);
      return new Response(null, { status: 502 });
    } finally {
      busy = false;
    }
  };
}
