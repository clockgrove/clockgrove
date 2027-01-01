import type { MakeKind } from "./ports.js";
import { ConfigError } from "./settings.js";

export type Report = (message: string) => void;
export type ProviderStep =
  | MakeKind
  | "read"
  | "speech"
  | "check"
  | "reread"
  | "judge"
  | "describe"
  | "transcribe"
  | "classify";

// After dispatch a billing mismatch still returns the ordinary check-failed frame.
export class BillingMismatch extends Error {}

/** A completed provider call with no usable answer. */
export class ProviderOutputError extends Error {
  constructor(
    message: string,
    readonly refused = false,
  ) {
    super(message);
  }
}

export function diagnostic(job: string | undefined, error: unknown): string {
  if (error instanceof ConfigError) return error.diagnostic;
  const step =
    job === "draw" || job === "paint" || job === "sound" || job === "check" ? job : "command";
  // Error.name can be supplied by a remote service.
  const name = error instanceof Error ? Object.getPrototypeOf(error)?.constructor?.name : undefined;
  const kind = typeof name === "string" && /^[A-Za-z_$][\w$]*$/.test(name) ? name : "Error";
  return `clockgrove-media: ${step} failed (${kind})`;
}

function failureKind(error: unknown) {
  if (error instanceof ProviderOutputError) return error.refused ? "refused" : "invalid output";
  if (error === "rate_limited" || error === "request_rejected" || error === "refused")
    return "refused";
  if (error === "aborted" || error === "timeout") return "timed out";
  if (error === "output" || error === "invalid" || error === "invalid_output")
    return "invalid output";
  if (error && typeof error === "object") {
    const status =
      "status" in error ? error.status : "statusCode" in error ? error.statusCode : undefined;
    if (
      status === 408 ||
      status === 504 ||
      (error instanceof Error &&
        (error.name === "TimeoutError" ||
          error.name === "AbortError" ||
          error.name === "APIConnectionTimeoutError"))
    )
      return "timed out";
    if (typeof status === "number" && status >= 400 && status < 500) return "refused";
  }
  return "unavailable";
}

// The transport can see a status that the SDK later reduces to "provider".
// Keep the first explanation for each step, even for concurrent lines and retries.
export function providerReporter(report?: Report) {
  const seen = new Set<ProviderStep>();
  return (step: ProviderStep, error: unknown) => {
    if (!report || seen.has(step)) return;
    seen.add(step);
    report(
      error instanceof BillingMismatch
        ? "billing: transcription usage does not fit duration billing"
        : `clockgrove-media: ${step} provider ${failureKind(error)}`,
    );
  };
}
