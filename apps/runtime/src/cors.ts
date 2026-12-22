// Standard CORS for the browser clients a world's deployment names (issue 669). Every route
// authenticates by a bearer token, never by ambient cookies, so the Origin grants nothing: a request
// with no Origin (a native client) or from another origin is answered on its token alone, and CORS
// only decides which browser pages may read the answer. Written by hand: see
// docs/adr/clockgrove-adr-cors-headers.md.

/** Engineering decision: ten minutes of cached preflight, below Chromium's 7200 s cap. */
export const CORS_MAX_AGE_SECONDS = 600;
const ALLOWED_METHODS = "GET, POST, OPTIONS";
// The MCP Streamable HTTP transport's request headers are allowed for a browser MCP client.
const ALLOWED_HEADERS =
  "authorization, content-type, x-correlation-id, traceparent, mcp-protocol-version, mcp-session-id, last-event-id, x-clockgrove-personal-details";
const EXPOSED_HEADERS = "retry-after, www-authenticate, mcp-session-id, traceresponse";

/**
 * `CLIENT_ORIGINS`: a JSON list of exact origins (`scheme://host[:port]`). Anything else trusts no
 * origin, so a bad setting never widens what browsers may read.
 */
export function clientOrigins(setting: string | undefined): ReadonlySet<string> {
  if (setting === undefined || setting.length === 0) return new Set();
  try {
    const value: unknown = JSON.parse(setting);
    if (!Array.isArray(value)) return new Set();
    const origins = value.filter(
      (entry): entry is string =>
        typeof entry === "string" && URL.canParse(entry) && new URL(entry).origin === entry,
    );
    return origins.length === value.length ? new Set(origins) : new Set();
  } catch {
    return new Set();
  }
}

/** Answers a preflight itself and adds CORS headers to `handle`'s answer for a configured origin. */
export async function withCors(
  request: Request,
  origins: ReadonlySet<string>,
  handle: () => Promise<Response>,
): Promise<Response> {
  const origin = request.headers.get("origin");
  const allowed = origin !== null && origins.has(origin);
  if (request.method === "OPTIONS" && request.headers.has("access-control-request-method")) {
    const headers = new Headers({ vary: "Origin", "cache-control": "no-store" });
    if (allowed) {
      headers.set("access-control-allow-origin", origin);
      headers.set("access-control-allow-methods", ALLOWED_METHODS);
      headers.set("access-control-allow-headers", ALLOWED_HEADERS);
      headers.set("access-control-max-age", String(CORS_MAX_AGE_SECONDS));
    }
    return new Response(null, { status: 204, headers });
  }
  const response = await handle();
  // A WebSocket upgrade is outside CORS; its answer carries the socket and is passed on untouched.
  if (origin === null || response.status === 101) return response;
  const headers = new Headers(response.headers);
  headers.append("vary", "Origin");
  if (allowed) {
    headers.set("access-control-allow-origin", origin);
    headers.set("access-control-expose-headers", EXPOSED_HEADERS);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
