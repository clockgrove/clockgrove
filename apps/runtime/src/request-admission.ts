import { SCENE_TICKET_PREFIX } from "@clockgrove/contracts";

/** The Workers Rate Limiting binding (`ratelimits` in Wrangler): one counter per key. */
export interface RequestLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface RequestAdmissionEnvironment {
  readonly PROVIDER_ENVIRONMENT?: string;
  /** The runtime's own origin, bound to this (world, environment)'s Worker alone. */
  readonly RUNTIME_ORIGIN?: string;
  readonly REQUEST_LIMIT?: RequestLimitBinding;
}

/**
 * Verifies a bearer token's signature, issuer, audience and expiry against the world's trusted
 * issuers, as authentication does; it rejects any token it does not accept.
 */
export type CallerVerifier = (
  credential: string,
) => Promise<{ readonly issuer: string; readonly subject: string }>;

/** The binding's period: Cloudflare allows only 10 or 60 seconds, and a world's budget is per minute. */
const RETRY_AFTER_SECONDS = 60;

const refusal = (status: number, error: string, headers: Record<string, string> = {}) =>
  Response.json({ error }, { status, headers: { "cache-control": "no-store", ...headers } });

/** Refuses plain HTTP on a hosted Worker, before anything else answers it (a CORS preflight too). */
export function refusePlainHttp(
  request: Request,
  env: RequestAdmissionEnvironment,
): Response | undefined {
  const hosted = env.PROVIDER_ENVIRONMENT !== "local" && env.PROVIDER_ENVIRONMENT !== "ci";
  return hosted && new URL(request.url).protocol === "http:"
    ? refusal(403, "https_required")
    : undefined;
}

/** A request's bearer credential, if it carries one. */
const bearerOf = (request: Request) =>
  /^Bearer\s+(\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];

/** A scene upgrade's connection ticket, carried in `Sec-WebSocket-Protocol` alone. */
const ticketOf = (request: Request) => {
  const carriers = (request.headers.get("sec-websocket-protocol") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.startsWith(SCENE_TICKET_PREFIX));
  return carriers.length === 1 ? carriers[0]?.slice(SCENE_TICKET_PREFIX.length) : undefined;
};

/** The verified caller of `credential`, or undefined when `verify` does not accept it. */
const callerOf = (credential: string | undefined, verify: CallerVerifier | undefined) =>
  credential === undefined || verify === undefined
    ? Promise.resolve(undefined)
    : verify(credential).catch(() => undefined);

const keyOf = (
  request: Request,
  env: RequestAdmissionEnvironment,
  caller: { readonly issuer: string; readonly subject: string } | undefined,
) => {
  const scope = env.RUNTIME_ORIGIN ?? "";
  return caller !== undefined
    ? `${scope} sub:${caller.issuer} ${caller.subject}`
    : `${scope} ip:${request.headers.get("cf-connecting-ip") ?? ""}`;
};

/**
 * The caller's rate-limit key: a verified token's (issuer, subject), or, on a scene upgrade with no
 * bearer, its verified connection ticket's (the same caller), else the client IP, so a forged
 * or invalid token is charged to its sender's address and never to the subject it names. Guest
 * tokens carry the guest as `sub`. Counters with the same namespace are shared across an account's
 * Workers, so every key is prefixed with this Worker's own runtime origin.
 */
export async function requestLimitKey(
  request: Request,
  env: RequestAdmissionEnvironment,
  verify?: CallerVerifier,
  verifyTicket?: CallerVerifier,
): Promise<string> {
  const bearer = bearerOf(request);
  const caller =
    bearer !== undefined ? callerOf(bearer, verify) : callerOf(ticketOf(request), verifyTicket);
  return keyOf(request, env, await caller);
}

async function charge(env: RequestAdmissionEnvironment, key: string) {
  const { success } = (await env.REQUEST_LIMIT?.limit({ key })) ?? { success: true };
  return success
    ? undefined
    : refusal(429, "rate_limited", { "retry-after": String(RETRY_AFTER_SECONDS) });
}

/** Spends one unit of the caller's request budget, refusing with 429 once it is spent. */
export async function admitRequest(
  request: Request,
  env: RequestAdmissionEnvironment,
  verify?: CallerVerifier,
  verifyTicket?: CallerVerifier,
): Promise<Response | undefined> {
  if (env.REQUEST_LIMIT === undefined) return undefined;
  return charge(env, await requestLimitKey(request, env, verify, verifyTicket));
}

/**
 * Set by the entry on a private-game request it has already charged. The entry removes any copy the
 * client sent, so only the entry's own mark reaches the game's Durable Object.
 */
export const ADMITTED_HEADER = "clockgrove-request-admitted";

/**
 * A private-game request at the entry. Guest tokens are signed with the game store's key, which only
 * its Durable Object holds, so a bearer the world's trusted issuers do not accept is left uncharged
 * and unmarked for the object (`admitDeferred`), which verifies it as the game does. Anything else
 * is charged here and marked. Returns the refusal, or the request to forward.
 */
export async function admitPrivateGameRequest(
  request: Request,
  env: RequestAdmissionEnvironment,
  verify: CallerVerifier,
): Promise<Request | Response> {
  const headers = new Headers(request.headers);
  headers.delete(ADMITTED_HEADER);
  if (env.REQUEST_LIMIT !== undefined) {
    const credential = bearerOf(request);
    const caller = await callerOf(credential, verify);
    if (credential !== undefined && caller === undefined) return new Request(request, { headers });
    const refused = await charge(env, keyOf(request, env, caller));
    if (refused !== undefined) return refused;
  }
  headers.set(ADMITTED_HEADER, "1");
  return new Request(request, { headers });
}

/**
 * Charges a private-game request the entry left unmarked: in its game's Durable Object, to its
 * verified guest or player (the game's own verifier, guest issuer included), else to the client IP;
 * with no verifier, where the request is answered before it reaches one (no game served, its
 * definition not loaded), to the client IP.
 */
export function admitDeferred(
  request: Request,
  env: RequestAdmissionEnvironment,
  verify?: CallerVerifier,
): Promise<Response | undefined> {
  return request.headers.has(ADMITTED_HEADER)
    ? Promise.resolve(undefined)
    : admitRequest(request, env, verify);
}
