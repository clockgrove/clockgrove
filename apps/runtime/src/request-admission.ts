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
  readonly RELAY_REQUEST_LIMIT?: RequestLimitBinding;
  readonly RELAY_ISSUER?: string;
  readonly RELAY_SUBJECT?: string;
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

type Caller = Awaited<ReturnType<typeof callerOf>>;

const isRelay = (caller: Caller, env: RequestAdmissionEnvironment) =>
  caller !== undefined &&
  caller.issuer === env.RELAY_ISSUER &&
  caller.subject === env.RELAY_SUBJECT;

// Guest MCP keeps its address budget unless the operator selected this verified program.
async function relayCaller(
  program: string | null,
  env: RequestAdmissionEnvironment,
  verify?: CallerVerifier,
) {
  if (!program || !env.RELAY_REQUEST_LIMIT) return undefined;
  const caller = await callerOf(program, verify);
  return isRelay(caller, env) ? caller : undefined;
}

async function charge(request: Request, env: RequestAdmissionEnvironment, caller: Caller) {
  const relay = isRelay(caller, env);
  const binding = relay ? (env.RELAY_REQUEST_LIMIT ?? env.REQUEST_LIMIT) : env.REQUEST_LIMIT;
  // Cloudflare shares a namespace across Workers in an account. Scope every counter to this world.
  const scope = env.RUNTIME_ORIGIN ?? "";
  const key =
    caller !== undefined
      ? `${scope} sub:${caller.issuer} ${caller.subject}`
      : `${scope} ip:${request.headers.get("cf-connecting-ip") ?? ""}`;
  const { success } = (await binding?.limit({ key })) ?? { success: true };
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
  program: string | null = null,
): Promise<Response | undefined> {
  if (env.REQUEST_LIMIT === undefined) return undefined;
  if (program) return charge(request, env, await relayCaller(program, env, verify));
  const bearer = bearerOf(request);
  const caller =
    bearer !== undefined ? callerOf(bearer, verify) : callerOf(ticketOf(request), verifyTicket);
  return charge(request, env, await caller);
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
  program: string | null = null,
): Promise<Request | Response> {
  const headers = new Headers(request.headers);
  headers.delete(ADMITTED_HEADER);
  if (env.REQUEST_LIMIT !== undefined) {
    const credential = bearerOf(request);
    const caller = program
      ? await relayCaller(program, env, verify)
      : await callerOf(credential, verify);
    if (credential !== undefined && caller === undefined) return new Request(request, { headers });
    const refused = await charge(request, env, caller);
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
