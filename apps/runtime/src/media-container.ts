import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { now } from "./clock.js";
import { makingCause } from "./media-failure.js";
import { type Recordings, sendWithSounds } from "./sound-shelf.js";
import {
  admittedInput,
  admittingTurn,
  type FreeJob,
  type FreeResult,
  freeFrames,
  mediaBill,
  mediaRetrySeconds,
  type PaidJob,
  renderTurn,
  type WorldMedia,
} from "./world-media.js";
import type { Outcome } from "./world-media-store.js";

type Launch = string | { fingerprint: string; startedAt: number };

interface LaunchState {
  deployment?: string | undefined;
  storage?:
    | undefined
    | {
        get(key: string): Promise<Launch | undefined>;
        put(key: string, value: Launch): Promise<void>;
      };
}

export interface FactoryState extends LaunchState {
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
export function containerFactory(slot: (key?: string) => Slot) {
  return {
    async warm(key: string) {
      await slot(key).fetch(new Request("https://factory/warm", { method: "POST" }));
    },
    service: {
      fetch: (url, init) => {
        const request = new Request(url, init);
        return slot(
          request.headers.get("x-slot") ?? request.headers.get("x-view") ?? undefined,
        ).fetch(request);
      },
    },
    async dispatchTurn(key: string, job: FreeJob) {
      const owner = slot(key);
      const reply = await owner.fetch(
        new Request("https://factory/turn", { method: "POST", body: JSON.stringify(job) }),
      );
      if (!reply.ok) throw new Error("Factory unavailable");
      const result = (await reply.json()) as FreeResult;
      return {
        ...result,
        async received() {
          await owner.fetch(
            new Request("https://factory/received", { method: "POST", body: job.clip }),
          );
        },
      };
    },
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
            cause: makingCause(reply.headers.get("cause")),
            drawing: new Uint8Array(await reply.arrayBuffer()),
          },
        };
      }
      return (await reply.json()) as { result: Outcome };
    },
  } satisfies Pick<WorldMedia, "service" | "dispatch" | "warm" | "dispatchTurn">;
}

function busyResponse() {
  return new Response(null, { status: 503, headers: { "Retry-After": String(mediaRetrySeconds) } });
}

/** Never replay a POST. Only the readiness probe can be retried. */
function commandSlot(
  container: FactoryState["container"],
  options: Parameters<typeof container.start>[0],
  { deployment, storage }: LaunchState,
) {
  let busy = false;
  // Reattaching is safe only for the same Worker version and exact launch credentials.
  let attached = false;
  let cold: number | undefined;
  let starting: ReturnType<typeof ready> | undefined;
  const fingerprint =
    deployment &&
    createHash("sha256")
      .update(JSON.stringify([deployment, options]))
      .digest("hex");
  let active = 0;
  let installing: { digest: string; work: Promise<void> } | undefined;
  // Same-pack requests share installation and run together. Each replacement
  // waits for all users of its predecessor, including their command responses.
  let batch:
    | {
        digest: string;
        ready: Promise<void>;
        idle: PromiseWithResolvers<void>;
        users: number;
      }
    | undefined;
  function join(digest: string) {
    if (batch?.digest !== digest) {
      batch = {
        digest,
        ready: batch?.idle.promise ?? Promise.resolve(),
        idle: Promise.withResolvers<void>(),
        users: 0,
      };
    }
    batch.users++;
    return batch;
  }
  async function ready() {
    if (!attached && container.running) {
      const launch = await storage?.get("launch");
      const saved = typeof launch === "string" ? launch : launch?.fingerprint;
      if (!fingerprint || saved !== fingerprint) await container.destroy();
      else if (typeof launch === "object") cold = launch.startedAt;
    }
    if (!container.running) {
      installing = undefined;
      // Bind the timer while stopped so a new owner can finish measuring this launch.
      cold = now();
      await storage?.put("launch", { fingerprint: fingerprint || "", startedAt: cold });
      container.start(options);
    }
    attached = true;
    // Five quiet minutes cover the 190 s command plus cold start and settlement.
    await container.setInactivityTimeout(300_000);
    const port = container.getTcpPort(8080);
    // Same 30 s readiness allowance as the upload container. Probe only, never replay POST.
    const deadline = now() + 30_000;
    for (let attempt = 0; attempt < 60 && now() < deadline; attempt++) {
      const probe = await port
        .fetch("http://factory/ready", { signal: AbortSignal.timeout(500) })
        .catch(() => undefined);
      if (probe?.ok) {
        if (cold !== undefined) {
          const totalMs = now() - cold;
          await storage?.put("launch", fingerprint || "");
          cold = undefined;
          console.log(
            JSON.stringify({
              event: "media_cold_start",
              role: options.entrypoint.at(-1) === "check" ? "check" : "media",
              totalMs,
            }),
          );
        }
        return { port, digest: probe.headers.get("digest") };
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return undefined;
  }
  function connect() {
    return (starting ??= ready().finally(() => {
      starting = undefined;
    }));
  }
  async function run(
    job: string,
    input: (() => Promise<string>) | ReadableStream<Uint8Array>,
    signal?: AbortSignal,
    recordings?: Recordings,
    free?: { digest?: string; load(): Promise<ArrayBuffer> },
  ) {
    if (free ? active >= 4 : busy) return busyResponse();
    if (free) active++;
    else busy = true;
    const group = free?.digest ? join(free.digest) : undefined;
    try {
      if (group) await group.ready;
      const body = typeof input === "function" ? await input() : input;
      signal?.throwIfAborted();
      const host = await connect();
      if (!host) return busyResponse();
      signal?.throwIfAborted();
      const { port } = host;
      if (free?.digest && free.digest !== host.digest) {
        const digest = free.digest;
        if (installing?.digest !== digest) {
          const work = free.load().then(async (bytes) => {
            const result = await port.fetch("http://factory/assets", {
              method: "PUT",
              body: bytes,
              headers: { digest },
              signal: AbortSignal.timeout(10_000),
            });
            if (!result.ok) throw new Error("Art installation failed");
          });
          installing = { digest, work };
        }
        const current = installing;
        try {
          await current.work;
        } finally {
          if (installing === current) installing = undefined;
        }
      }
      // The factory kills the command after 30 s (free) or 190 s. Leave ten more for the final frame.
      const send = async (body: string | ReadableStream<Uint8Array>) => {
        const timeout = AbortSignal.timeout(free ? 40_000 : 200_000);
        const reply = await port.fetch(`http://factory/${job}`, {
          method: "POST",
          body,
          ...(free && { headers: { "x-free": "1" } }),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (reply.status === 503) return busyResponse();
        return new Response(await reply.arrayBuffer(), { status: reply.status });
      };
      return await (typeof body === "string" ? sendWithSounds(body, recordings, send) : send(body));
    } finally {
      if (group && --group.users === 0) {
        if (group === batch) batch = undefined;
        group.idle.resolve();
      }
      if (free) active--;
      else busy = false;
    }
  }
  return { run, connect };
}

/** A separate private binding. No making jobs, player headers or storage credentials. */
export function checkSlot(
  container: FactoryState["container"],
  env: Record<string, string>,
  launch: LaunchState,
): Slot["fetch"] {
  const { run } = commandSlot(
    container,
    {
      entrypoint: ["node", "/clockgrove/apps/media-factory/container.mjs", "check"],
      enableInternet: true,
      env,
    },
    launch,
  );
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
  const header = new TextEncoder().encode(`${JSON.stringify(policy)}\n`);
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
  const { run: dispatch, connect } = commandSlot(
    state.container,
    {
      entrypoint: ["node", "/clockgrove/apps/media-factory/container.mjs"],
      enableInternet: !!key,
      env: key ? { AI_GATEWAY_API_KEY: key } : {},
    },
    state,
  );
  async function load(digest: string) {
    const file = await assets?.get(`factory/${digest}.json`);
    if (!file) throw new Error("Missing world media assets");
    const bytes = await file.arrayBuffer();
    if (Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex") !== digest)
      throw new Error("Wrong world media assets");
    return bytes;
  }
  function run(job: string, body: string, recordings?: Recordings) {
    return dispatch(
      job,
      async () => {
        const input = JSON.parse(body);
        if (!input.digest) return body;
        const { look, set, files } = JSON.parse(new TextDecoder().decode(await load(input.digest)));
        return JSON.stringify({ ...input, look, set, files }) + "\n";
      },
      undefined,
      recordings,
    );
  }

  const receipts = new Map<string, () => void>();
  const cached = freeFrames();
  async function serve(request: Request, job: string) {
    const body = await request.text();
    const input = JSON.parse(body);
    if (job === "sound" && (input.kind !== "clip" || input.making !== undefined))
      return run(job, body);
    return cached(request, () =>
      dispatch(job, async () => body, request.signal, undefined, {
        digest: input.digest,
        load: () => load(input.digest),
      }),
    );
  }

  async function paid({ scope, request, input }: PaidJob) {
    // The caller checks the live grant on both sides of this internal operation.
    // The object alone owns the reservation, command and final transaction.
    const result = await store(scope)(
      { ...request, allowed: async () => true },
      async (_, qualifiedReader, recordings, limitCalls) => {
        if (!key) return { spentMicrousd: 0, cause: "not-configured" };
        const audio = request.medium === "sound";
        return mediaBill(
          await run(
            audio ? "sound" : "paint",
            admittedInput(input, qualifiedReader, limitCalls),
            recordings,
          ),
          audio,
          false,
          !!request.shelf,
        );
      },
    );
    if ("frame" in result)
      return new Response(new Uint8Array(result.frame), { headers: { result: result.status } });
    if (result.status === "failed" && result.drawing && result.attempt)
      return new Response(new Uint8Array(result.drawing), {
        headers: { result: "drawing", attempt: result.attempt, cause: result.cause },
      });
    return Response.json({ result });
  }
  return async (request: Request) => {
    const job = new URL(request.url).pathname.slice(1);
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (job === "warm")
      return (await connect()) ? new Response(null, { status: 204 }) : busyResponse();
    if (job === "received") {
      receipts.get(await request.text())?.();
      return new Response(null, { status: 204 });
    }
    if (job === "admitting")
      return new Response(null, { status: admittingTurn(await request.text()) ? 204 : 404 });
    if (job === "turn") {
      const { turn, grant, forms, wait, clip, settings } = (await request.json()) as FreeJob;
      const factory: WorldMedia = {
        settings,
        store,
        retain(start) {
          const work = start();
          state.retain(work);
          return work;
        },
        service: {
          fetch(url, init) {
            const command = new Request(url, init);
            return serve(command, new URL(command.url).pathname.slice(1));
          },
        },
      };
      const result = renderTurn(
        factory,
        {
          ...turn,
          automatic: false,
          presents: "both",
          grant: async () => grant,
          story: async () => undefined,
        },
        forms,
        wait,
        clip,
        () =>
          new Promise<boolean>((resolve) => {
            // Allow one more turn budget for the caller to acknowledge inline parts.
            const timer = setTimeout(() => {
              receipts.delete(clip);
              resolve(false);
            }, 2000);
            receipts.set(clip, () => {
              clearTimeout(timer);
              receipts.delete(clip);
              resolve(true);
            });
          }),
      );
      state.retain(result);
      return Response.json(await result);
    }
    if (job === "paid") {
      const work = paid((await request.json()) as PaidJob);
      state.retain(work);
      return work;
    }
    if (job !== "draw" && job !== "sound") return new Response(null, { status: 404 });
    return serve(request, job);
  };
}
