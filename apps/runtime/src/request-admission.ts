import { decodeJwt } from "jose";

/** The Workers Rate Limiting binding (`ratelimits` in Wrangler): one counter per key. */
export interface RequestLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface RequestAdmissionEnvironment {
  readonly PROVIDER_ENVIRONMENT?: string;
  readonly REQUEST_LIMIT?: RequestLimitBinding;
}

/** The binding's period: Cloudflare allows only 10 or 60 seconds, and a world's budget is per minute. */
const RETRY_AFTER_SECONDS = 60;

const refusal = (status: number, error: string, headers: Record<string, string> = {}) =>
  Response.json({ error }, { status, headers: { "cache-control": "no-store", ...headers } });

/**
 * The caller's rate-limit key. The bearer token's claims are read unverified: a forged subject only
 * spends its own budget and is then refused by authentication. Guest tokens carry the guest as `sub`.
 */
export function requestLimitKey(request: Request): string {
  const bearer = /^Bearer\s+(\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
  if (bearer !== undefined) {
    try {
      const { iss, sub } = decodeJwt(bearer);
      if (typeof iss === "string" && iss !== "" && typeof sub === "string" && sub !== "")
        return `sub:${iss} ${sub}`;
    } catch {}
  }
  return `ip:${request.headers.get("cf-connecting-ip") ?? ""}`;
}

/** Refuses plain HTTP on a hosted Worker, then spends one unit of the caller's request budget. */
export async function admitRequest(
  request: Request,
  env: RequestAdmissionEnvironment,
): Promise<Response | undefined> {
  const hosted = env.PROVIDER_ENVIRONMENT !== "local" && env.PROVIDER_ENVIRONMENT !== "ci";
  if (hosted && new URL(request.url).protocol === "http:") return refusal(403, "https_required");
  if (env.REQUEST_LIMIT === undefined) return undefined;
  const { success } = await env.REQUEST_LIMIT.limit({ key: requestLimitKey(request) });
  return success
    ? undefined
    : refusal(429, "rate_limited", { "retry-after": String(RETRY_AFTER_SECONDS) });
}
