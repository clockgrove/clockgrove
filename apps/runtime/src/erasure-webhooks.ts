import type { PostgreSqlClient } from "@clockgrove/persistence";
import type { WebhookSender } from "@modelcontextprotocol/server/ext/events";
import { now } from "./clock.js";
import { trustedIssuersFromSettings } from "./trusted-issuers.js";
import { SWEEP_LIMIT, SWEEP_MS, signedWebhookHeaders } from "./usage-webhooks.js";
import { listed } from "./visitor-webhooks.js";

export type ErasureHooks = ReadonlyMap<string, { url: string; secret: string }>;

export function erasureHooks(
  env: {
    ERASURE_WEBHOOKS?: string;
    TRUSTED_ISSUERS?: string;
    TRUSTED_ISSUER_KEYS?: string;
    PROVIDER_ENVIRONMENT?: string;
  },
  origins: ReadonlySet<string>,
): ErasureHooks {
  if (!env.ERASURE_WEBHOOKS) return new Map();
  try {
    const trusted = trustedIssuersFromSettings(
      env.TRUSTED_ISSUERS,
      env.TRUSTED_ISSUER_KEYS,
      env.PROVIDER_ENVIRONMENT,
    );
    const settings: unknown = JSON.parse(env.ERASURE_WEBHOOKS);
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error();
    const hooks = new Map<string, { url: string; secret: string }>();
    const secrets = new Set<string>();
    for (const [issuer, hook] of Object.entries(settings)) {
      if (
        !trusted.some((t) => t.issuer === issuer && !t.callerKind) ||
        typeof hook?.url !== "string" ||
        !listed(origins, hook.url) ||
        typeof hook.secret !== "string" ||
        !hook.secret.startsWith("whsec_") ||
        // Require at least the HMAC-SHA256 output length in key bytes.
        atob(hook.secret.slice(6)).length < 32 ||
        secrets.has(hook.secret)
      )
        throw new Error();
      secrets.add(hook.secret);
      hooks.set(issuer, { url: hook.url, secret: hook.secret });
    }
    return hooks;
  } catch {
    // Parse errors can contain fragments of the secret.
    throw new Error("Invalid erasure webhook settings");
  }
}

interface Delivery {
  requestId: string;
  lease: string;
  tenantId: string;
  worldId: string;
  issuer: string;
  subject: string;
}

export async function sweepErasureWebhooks(
  client: PostgreSqlClient,
  hooks: ErasureHooks,
  send: WebhookSender,
) {
  const deadline = now() + SWEEP_MS;
  for (let count = 0; count < SWEEP_LIMIT && now() < deadline; count++) {
    const { rows } = await client.query("SELECT clockgrove.lease_erasure_delivery() AS work");
    const { work } = rows[0] as { work: Delivery | { expired: true } | null };
    if (!work) break;
    if ("expired" in work) continue;
    const hook = hooks.get(work.issuer);
    if (!hook) continue;
    const { lease, requestId, tenantId, worldId, issuer, subject } = work;
    const body = JSON.stringify({
      type: "player.access-ended",
      requestId,
      tenantId,
      worldId,
      issuer,
      subject,
    });
    const headers = signedWebhookHeaders(hook.secret, "access-ended-" + work.requestId, body);
    const result = await send({
      url: hook.url,
      body,
      headers,
      trusted: false,
      signal: new AbortController().signal,
    });
    // Leave failures leased. The same recovery also handles a crash after POST.
    if ("status" in result && result.status >= 200 && result.status < 300)
      await client.query("SELECT clockgrove.ack_erasure_delivery($1,$2)", [work.requestId, lease]);
  }
}
