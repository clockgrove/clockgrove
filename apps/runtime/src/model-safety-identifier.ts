import type {
  ModelAttribution,
  ModelGatewayOptions,
  TranscriptionPort,
} from "@clockgrove/model-gateway";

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
  return (attribution: ModelAttribution) =>
    principalSafetyIdentifier(secret, attribution.tenantId, attribution.principalId);
}

/** The same identifier for a call outside the gateway: an embedding or a transcription. */
export async function principalSafetyIdentifier(
  secret: string | undefined,
  tenantId: string,
  principalId: string | undefined,
): Promise<string | undefined> {
  if (!secret || !principalId) return undefined;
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
      JSON.stringify(["clockgrove/model-safety-identifier/v1", tenantId, principalId]),
    ),
  );
  return Array.from(new Uint8Array(mac).subarray(0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** A transcription port that sends the submitting principal's identifier with each request. */
export function principalTranscription(adapter: TranscriptionPort, secret: string | undefined) {
  return {
    async transcribe(request: {
      readonly audio: Uint8Array;
      readonly mediaType: "audio/ogg" | "audio/mp4";
      readonly principal?: { readonly tenantId: string; readonly principalId: string };
    }) {
      const { principal, ...rest } = request;
      const safetyIdentifier =
        principal === undefined
          ? undefined
          : await principalSafetyIdentifier(secret, principal.tenantId, principal.principalId);
      return adapter.transcribe({
        ...rest,
        ...(safetyIdentifier === undefined ? {} : { safetyIdentifier }),
      });
    },
  };
}
