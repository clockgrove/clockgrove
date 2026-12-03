/** The measurements the client records, each with the categories it records under. */
export interface ClientTelemetryCategories {
  readonly reducer_latency_ms: "snapshot" | "patch" | "control";
  readonly scene_recovery: "gap" | "reconnect" | "snapshot_fallback";
  readonly client_errors: "socket" | "query";
  readonly interaction_outcome: "accepted" | "refused" | "failed";
}

/** Where the client reports its measurements; telemetry is not canonical. */
export interface ClientTelemetry {
  measure<N extends keyof ClientTelemetryCategories>(
    name: N,
    category: ClientTelemetryCategories[N],
    value: number,
  ): void;
}

/** Records one point; a failing sink changes nothing. */
export function record<N extends keyof ClientTelemetryCategories>(
  telemetry: ClientTelemetry | undefined,
  name: N,
  category: ClientTelemetryCategories[N],
  value = 1,
): void {
  if (!telemetry) return;
  try {
    telemetry.measure(name, category, value);
  } catch {
    // Telemetry is not canonical.
  }
}

/** Runs `run` and records its wall time as a latency point. */
export function timed<T>(
  telemetry: ClientTelemetry | undefined,
  name: "reducer_latency_ms",
  category: ClientTelemetryCategories["reducer_latency_ms"],
  run: () => T,
): T {
  if (!telemetry) return run();
  const started = performance.now();
  try {
    return run();
  } finally {
    record(telemetry, name, category, performance.now() - started);
  }
}
