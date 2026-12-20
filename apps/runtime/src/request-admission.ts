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

/**
 * The caller's rate-limit key: a verified token's (issuer, subject), else the client IP, so a forged
 * or invalid token is charged to its sender's address and never to the subject it names. Guest
 * tokens carry the guest as `sub`. Counters with the same namespace are shared across an account's
 * Workers, so every key is prefixed with this Worker's own runtime origin.
 */
export async function requestLimitKey(
  request: Request,
  env: RequestAdmissionEnvironment,
  verify?: CallerVerifier,
): Promise<string> {
  const scope = env.RUNTIME_ORIGIN ?? "";
  const bearer = /^Bearer\s+(\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
  if (bearer !== undefined && verify !== undefined) {
    const caller = await verify(bearer).catch(() => undefined);
    if (caller !== undefined) return `${scope} sub:${caller.issuer} ${caller.subject}`;
  }
  return `${scope} ip:${request.headers.get("cf-connecting-ip") ?? ""}`;
}

/** Spends one unit of the caller's request budget, refusing with 429 once it is spent. */
export async function admitRequest(
  request: Request,
  env: RequestAdmissionEnvironment,
  verify?: CallerVerifier,
): Promise<Response | undefined> {
  if (env.REQUEST_LIMIT === undefined) return undefined;
  const key = await requestLimitKey(request, env, verify);
  const { success } = await env.REQUEST_LIMIT.limit({ key });
  return success
    ? undefined
    : refusal(429, "rate_limited", { "retry-after": String(RETRY_AFTER_SECONDS) });
}
