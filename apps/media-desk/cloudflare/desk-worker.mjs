// The media desk's Worker on Cloudflare (docs/runbooks/media-desk-deploy.md): it answers under the
// world's host at `/media-desk/`, and hands each request, without that prefix, to the desk running
// in its one container. The container is started with the environment the deploy gave this Worker
// as its one secret, `MEDIA_DESK_CONTAINER_ENV`, and kept beside the world's database by the
// Durable Object's location hint and the container's region constraint.
const prefix = "/media-desk";
// How long a cold container may take to answer its first request: the desk loads its parts first.
const startTries = 60;
const startPauseMs = 500;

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

/** The Durable Object that owns the desk's container. */
export class MediaDesk {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const container = this.ctx.container;
    const port = container.getTcpPort(Number(this.env.MEDIA_DESK_PORT));
    try {
      if (!container.running) {
        container.start({
          env: JSON.parse(this.env.MEDIA_DESK_CONTAINER_ENV),
          enableInternet: true,
        });
        // Ready once the desk answers anything; until then its port refuses the connection.
        for (let attempt = 1; ; attempt++) {
          try {
            await port.fetch("http://desk/");
            break;
          } catch (error) {
            if (attempt >= startTries) throw error;
            await new Promise((resolve) => setTimeout(resolve, startPauseMs));
          }
        }
      }
      return await port.fetch(request.url, request);
    } catch (error) {
      // The world reads a desk that does not answer as off, and play goes on in words.
      console.error("media desk unreachable", String(error));
      return down();
    }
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
