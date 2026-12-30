import { sha256Hex } from "@clockgrove/kernel";

let enabled = false;

/** Enable call summaries only in isolates started by the local world entry. */
export function enableLocalModelLog(): void {
  enabled = true;
}

/** Composite call ids can include a caller's command id. Keep only their digest. */
export function logModelCall(
  feature: string,
  callId: string,
  outcome: string,
  costMicrousd: number | null,
): void {
  if (!enabled) return;
  console.info(
    JSON.stringify({
      event: "model-call",
      feature,
      callIdSha256: sha256Hex(new TextEncoder().encode(callId)),
      outcome,
      costMicrousd,
    }),
  );
}
