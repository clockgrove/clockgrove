// The media desk's Worker on Cloudflare (docs/runbooks/media-desk-deploy.md): it answers under the
// world's host at `/media-desk/`, and hands each request, without that prefix, to the desk running
// in its one container. The container is started with the environment the deploy gave this Worker
// as its one secret, `MEDIA_DESK_CONTAINER_ENV`, and kept beside the world's database by the
// Durable Object's location hint and the container's region constraint.
const prefix = "/media-desk";
// How long a cold container may take to answer its first request: the desk loads its parts first.
const startTries = 60;
const startPauseMs = 500;
// How long a desk with earlier settings may take to finish what it is doing before it is ended.
const stopWaitMs = 15_000;

const down = () =>
  new Response(JSON.stringify({ error: "media-desk-down" }), {
    status: 503,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

/** The request as the desk sees it: the same, on its own path, or undefined outside the prefix. */
export function deskRequest(request) {
  const url = new URL(request.url);
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return undefined;
  url.pathname = url.pathname.slice(prefix.length) || "/";
  return new Request(url, request);
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A digest of the desk's environment, which holds secrets and is never stored itself. */
async function digest(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The Durable Object that owns the desk's container. */
export class MediaDesk {
  // Whether this object has seen its container answer with the environment deployed now.
  ready = false;
  // The start under way, which every request that finds the desk not ready waits for.
  starting = undefined;

  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const { container } = this.ctx;
    try {
      if (!this.ready || !container.running) {
        this.starting ??= this.start().finally(() => {
          this.starting = undefined;
        });
        await this.starting;
      }
      // Workers reach a container's port over plain HTTP only, and refuse an `https:` URL.
      const url = request.url.replace(/^https:/u, "http:");
      return await this.port().fetch(url, request);
    } catch (error) {
      // The world reads a desk that does not answer as off, and play goes on in words.
      console.error("media desk unreachable", String(error));
      return down();
    }
  }

  port() {
    return this.ctx.container.getTcpPort(Number(this.env.MEDIA_DESK_PORT));
  }

  /** Runs the desk with the environment deployed now, and waits until it answers. */
  async start() {
    const { container, storage } = this.ctx;
    this.ready = false;
    // A deploy that changes settings alone keeps the image, so the container may still be running
    // with the settings before it: a part since turned off, or an old budget.
    const deployed = await digest(this.env.MEDIA_DESK_CONTAINER_ENV);
    if (container.running && (await storage.get("environment")) === deployed) this.watch();
    else {
      if (container.running) await this.stop();
      await storage.put("environment", deployed);
    }
    // Ready once the desk answers anything; until then its port refuses the connection.
    for (let attempt = 1; ; attempt++) {
      if (!container.running) {
        container.start({
          env: JSON.parse(this.env.MEDIA_DESK_CONTAINER_ENV),
          enableInternet: true,
        });
        this.watch();
      }
      try {
        await this.port().fetch("http://desk/");
        this.ready = true;
        return;
      } catch (error) {
        if (attempt >= startTries) throw error;
        await pause(startPauseMs);
      }
    }
  }

  /** `running` turns false when the container stops by itself only while it is monitored. */
  watch() {
    this.ctx.container.monitor().catch((error) => {
      console.error("media desk container stopped", String(error));
    });
  }

  /** Lets the desk save its ledger and finish its checks, as it does on SIGTERM, then ends it. */
  async stop() {
    const { container } = this.ctx;
    const stopped = container.monitor().catch(() => undefined);
    container.signal(15);
    await Promise.race([stopped, pause(stopWaitMs)]);
    if (container.running) await container.destroy();
  }
}

export default {
  async fetch(request, env) {
    const forwarded = deskRequest(request);
    if (forwarded === undefined) return new Response("not found", { status: 404 });
    // One desk per world: the desk keeps its picture tickets in memory.
    const id = env.MEDIA_DESK.idFromName("desk");
    return env.MEDIA_DESK.get(id, { locationHint: env.MEDIA_DESK_LOCATION_HINT }).fetch(forwarded);
  },
};
