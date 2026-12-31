import { Buffer } from "node:buffer";
import { now } from "./clock.js";
import { type Recordings, sendWithSounds } from "./sound-shelf.js";
import {
  admittedInput,
  mediaBill,
  mediaRetrySeconds,
  type PaidJob,
  type WorldMedia,
} from "./world-media.js";
import type { Outcome } from "./world-media-store.js";

export interface FactoryState {
  container: {
    running: boolean;
    start(options: {
      entrypoint: string[];
      enableInternet: boolean;
      env: Record<string, string>;
    }): void;
    setInactivityTimeout(ms: number): Promise<void>;
    getTcpPort(port: number): { fetch(url: string, init?: RequestInit): Promise<Response> };
    destroy(): Promise<void>;
  };
  retain(work: Promise<unknown>): void;
}

type Slot = { fetch(request: Request): Promise<Response> };

// Each slot has one owner. Never retry a command on a different instance after dispatch.
export function containerFactory(slot: () => Slot) {
  return {
    service: { fetch: (url, init) => slot().fetch(new Request(url, init)) },
    async dispatch(job: PaidJob) {
      const reply = await slot().fetch(
        new Request("https://factory/paid", { method: "POST", body: JSON.stringify(job) }),
      );
      if (!reply.ok) throw new Error("Factory unavailable");
      const status = reply.headers.get("result");
      if (status === "made" || status === "kept") {
        return { result: { status, frame: new Uint8Array(await reply.arrayBuffer()) } };
      }
      if (status === "drawing") {
        return {
          result: {
            status: "failed",
            attempt: reply.headers.get("attempt")!,
            drawing: new Uint8Array(await reply.arrayBuffer()),
          },
        };
      }
      return (await reply.json()) as { result: Outcome; failure?: string };
    },
  } satisfies Pick<WorldMedia, "service" | "dispatch">;
}

function busyResponse() {
  return new Response(null, { status: 503, headers: { "Retry-After": String(mediaRetrySeconds) } });
}

/** Never replay a POST. Only the readiness probe can be retried. */
function commandSlot(
  container: FactoryState["container"],
  options: Parameters<typeof container.start>[0],
) {
  let busy = false;
  let started = false;
  return async (
    job: string,
    input: (() => Promise<string>) | ReadableStream<Uint8Array>,
    signal?: AbortSignal,
    recordings?: Recordings,
  ) => {
    if (busy) return busyResponse();
    busy = true;
    try {
      const body = typeof input === "function" ? await input() : input;
      signal?.throwIfAborted();
      // Discard any credentials inherited from an earlier deployment.
      if (!started && container.running) await container.destroy();
      if (!container.running) {
        container.start(options);
        started = true;
      }
      // Five quiet minutes cover the 190 s command plus cold start and settlement.
      await container.setInactivityTimeout(300_000);
      const port = container.getTcpPort(8080);
      // Same 30 s readiness allowance as the upload container. Probe only, never replay POST.
      const deadline = now() + 30_000;
      for (let attempt = 0; attempt < 60 && now() < deadline; attempt++) {
        signal?.throwIfAborted();
        const ready = await port
          .fetch("http://factory/ready", { signal: AbortSignal.timeout(500) })
          .catch(() => undefined);
        if (ready?.ok) {
          // The factory kills the command after 190 s. Leave ten more for the final frame.
          const send = async (body: string | ReadableStream<Uint8Array>) => {
            const timeout = AbortSignal.timeout(200_000);
            const reply = await port.fetch("http://factory/" + job, {
              method: "POST",
              body,
              signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            });
            if (reply.status === 503) return busyResponse();
            return new Response(await reply.arrayBuffer(), { status: reply.status });
          };
          return await (typeof body === "string"
            ? sendWithSounds(body, recordings, send)
            : send(body));
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return busyResponse();
    } finally {
      busy = false;
    }
  };
}

/** A separate private binding. No making jobs, player headers or storage credentials. */
export function checkSlot(
  container: FactoryState["container"],
  env: Record<string, string>,
): Slot["fetch"] {
  const run = commandSlot(container, {
    entrypoint: ["node", "/clockgrove/apps/media-factory/container.mjs", "check"],
    enableInternet: true,
    env,
  });
  return async (request) => {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/check")
      return new Response(null, { status: 404 });
    if (!request.body) return new Response(null, { status: 400 });
    return run("check", request.body, request.signal);
  };
}

/** The caller builds policy from world settings. The file never enters the JSON parser. */
export async function checkUpload(
  slot: Slot,
  policy: object,
  file: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  completed?: () => void,
) {
  signal.throwIfAborted();
  const header = new TextEncoder().encode(JSON.stringify(policy) + "\n");
  const reader = file.getReader();
  let stopped = false;
  const stop = () => {
    // Cancelling a pending read also returns done, without reaching file EOF.
    stopped = true;
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(header);
      },
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          signal.throwIfAborted();
          controller.close();
          if (!stopped) completed?.();
        } else controller.enqueue(value);
      },
      cancel: stop,
    });
    const init: RequestInit = { method: "POST", body, signal, duplex: "half" };
    return await slot.fetch(new Request("https://factory/check", init));
  } finally {
    // A busy slot or an early refusal can finish without consuming the upload.
    signal.removeEventListener("abort", stop);
    stop();
  }
}

/** Only called through the world's private binding, after authorization in worldTurn. */
export function mediaSlot(
  state: FactoryState,
  key: string | undefined,
  store: WorldMedia["store"],
  assets?: { get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null> },
): Slot["fetch"] {
  const dispatch = commandSlot(state.container, {
    entrypoint: ["node", "/clockgrove/apps/media-factory/container.mjs"],
    enableInternet: !!key,
    env: key ? { AI_GATEWAY_API_KEY: key } : {},
  });
  function run(job: string, body: string, recordings?: Recordings) {
    return dispatch(
      job,
      async () => {
        const input = JSON.parse(body);
        if (input.digest) {
          const file = await assets?.get("factory/" + input.digest + ".json");
          if (!file) throw new Error("Missing world media assets");
          const bytes = await file.arrayBuffer();
          const digest = await crypto.subtle.digest("SHA-256", bytes);
          if (Buffer.from(digest).toString("hex") !== input.digest)
            throw new Error("Wrong world media assets");
          const { look, set, files } = JSON.parse(new TextDecoder().decode(bytes));
          body = JSON.stringify({ ...input, look, set, files }) + "\n";
        }
        return body;
      },
      undefined,
      recordings,
    );
  }

  async function paid({ scope, request, input }: PaidJob) {
    let failure: string | undefined;
    // The caller checks the live grant on both sides of this internal operation.
    // The object alone owns the reservation, command and final transaction.
    const result = await store(scope)(
      { ...request, allowed: async () => true },
      async (_, qualifiedReader, recordings, limitCalls) => {
        const audio = request.medium === "sound";
        return mediaBill(
          await run(
            audio ? "sound" : "paint",
            admittedInput(input, qualifiedReader, limitCalls),
            recordings,
          ),
          audio,
          false,
          false,
          (why) => {
            failure = why;
          },
          !!request.shelf,
        );
      },
    );
    if ("frame" in result)
      return new Response(new Uint8Array(result.frame), { headers: { result: result.status } });
    if (result.status === "failed" && result.drawing && result.attempt)
      return new Response(new Uint8Array(result.drawing), {
        headers: { result: "drawing", attempt: result.attempt },
      });
    return Response.json({ result, failure });
  }
  return async (request: Request) => {
    const job = new URL(request.url).pathname.slice(1);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (job === "paid") {
      const work = paid((await request.json()) as PaidJob);
      state.retain(work);
      return work;
    }
    if (job !== "draw" && job !== "sound") return new Response(null, { status: 404 });
    return run(job, await request.text());
  };
}
