// @ts-expect-error -- repository-local Node runner has no declarations.
import { frameLimit, isJob, jobTimeout, runMedia } from "../../media-factory/runner.mjs";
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
    if (busy) return refuse(503);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(jobTimeout)]);
    const deadline = new AbortController();
    let streaming = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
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
      // The free command has two seconds of work once its modules and input are loaded.
      // Paid work continues to settlement even after the turn has answered.
      const commandSignal = paid ? signal : AbortSignal.any([signal, deadline.signal]);
      const running = command(job, frame, {
        signal: commandSignal,
        ...(!paid && {
          ready: () => {
            timer ??= setTimeout(() => deadline.abort(), 2000);
          },
        }),
        ...(paid && account && { gatewayKey: account.key }),
      });
      const headers = { "content-type": "application/octet-stream", "cache-control": "no-store" };
      if (!paid) {
        // Acknowledge admission before cold startup. The body owns the slot until
        // the command finishes. A ready-work timeout closes it without a frame.
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              const output = await Promise.race([
                running,
                new Promise<never>((_, reject) => {
                  commandSignal.throwIfAborted();
                  commandSignal.addEventListener("abort", () => reject(commandSignal.reason), {
                    once: true,
                  });
                }),
              ]);
              controller.enqueue(new Uint8Array(output));
              controller.close();
            } catch (error) {
              if (deadline.signal.aborted && controller.desiredSize !== 0) controller.close();
              else controller.error(error);
            } finally {
              clearTimeout(timer);
              busy = false;
            }
          },
          cancel() {
            deadline.abort();
          },
        });
        streaming = true;
        return new Response(body, { headers });
      }
      const output = await running;
      const end = output.indexOf(10);
      if (end < 0) return refuse(502);
      if (settle) settle(JSON.parse(output.toString("utf8", 0, end)).spentMicrousd);
      return new Response(new Uint8Array(output), { headers });
    } catch {
      // Once admitted, a lost or unreadable bill leaves the full charge in place.
      return refuse(502);
    } finally {
      if (!streaming) busy = false;
    }
  };
}
