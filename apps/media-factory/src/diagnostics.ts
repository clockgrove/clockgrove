import type { MakeKind } from "./ports.js";
import { ConfigError } from "./settings.js";

export type Report = (message: string) => void;
export type ProviderStep =
  | MakeKind
  | "read"
  | "speech"
  | "check"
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
  if (error === "output" || error === "invalid_output") return "invalid output";
  if (error && typeof error === "object") {
    const metadata = "$metadata" in error ? error.$metadata : undefined;
    const status =
      "status" in error
        ? error.status
        : "statusCode" in error
          ? error.statusCode
          : metadata && typeof metadata === "object" && "httpStatusCode" in metadata
            ? metadata.httpStatusCode
            : undefined;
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

function inputFailure(step: ProviderStep, error: unknown) {
  if (error instanceof BillingMismatch)
    return "billing: transcription usage does not fit duration billing";
  if (step === "judge" && error === "input_too_large")
    return "judge.input: text and questions exceed the request size limit";
  // Assetgrove distinguishes invalid requests from unusable provider output.
  if (error !== "invalid") return undefined;
  if (step === "image") return "making.painter.model: invalid image request";
  if (step === "read") return "making.reader: invalid picture reading request";
  if (step === "speech" || step === "check") return `making.${step}: invalid line request`;
  return "making.sound: invalid sound request";
}

// The transport can see a status that the SDK later reduces to "provider".
// Keep the first explanation for each step, even for concurrent lines and retries.
export function providerReporter(report?: Report) {
  const seen = new Set<string>();
  return (step: ProviderStep, error: unknown) => {
    if (!report) return;
    const local = inputFailure(step, error);
    const key = local ?? step;
    if (seen.has(key)) return;
    seen.add(key);
    report(local ?? `clockgrove-media: ${step} provider ${failureKind(error)}`);
  };
}
