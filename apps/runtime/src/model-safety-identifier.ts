import type { ModelAttribution, ModelGatewayOptions } from "@clockgrove/model-gateway";

const keys = new Map<string, Promise<CryptoKey>>();
const encoder = new TextEncoder();

/**
 * The gateway's per-principal safety identifier (issue 270): a keyed HMAC-SHA-256 of the tenant and
 * principal under `RUNTIME_SIGNING_SECRET`, as 32 hex characters. Stable for a principal, never the
 * principal ID; none without a secret.
 */
export function modelSafetyIdentifier(
  secret: string | undefined,
): NonNullable<ModelGatewayOptions["safetyIdentifier"]> {
  return async (attribution: ModelAttribution) => {
    if (!secret || !attribution.principalId) return undefined;
    let key = keys.get(secret);
    if (key === undefined) {
      key = crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      keys.set(secret, key);
    }
    const mac = await crypto.subtle.sign(
      "HMAC",
      await key,
      encoder.encode(
        JSON.stringify([
          "clockgrove/model-safety-identifier/v1",
          attribution.tenantId,
          attribution.principalId,
        ]),
      ),
    );
    return Array.from(new Uint8Array(mac).subarray(0, 16), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  };
}
