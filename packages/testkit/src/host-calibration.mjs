// A host's speed against the reference host, for wall-time bounds that must hold on slower CI hosts.
import { pbkdf2Sync } from "node:crypto";

/**
 * Decision: the calibration's time on the reference host, the local development host class,
 * measured 2026-11-17 as the best of ten runs (588 to 733 ms) on an AMD Ryzen 9 5900XT
 * 16-Core Processor (os.cpus()[0].model).
 */
export const CALIBRATION_REFERENCE_MS = 590;

/** A fixed single-thread CPU workload, timed in ms: the best of 3 runs, to reduce noise. */
export function calibrate() {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 3; run += 1) {
    const started = performance.now();
    pbkdf2Sync("clockgrove-calibration", "clockgrove-salt", 5_000_000, 32, "sha256");
    best = Math.min(best, performance.now() - started);
  }
  return Math.round(best);
}

/** `baseMs` on a host whose calibration took `calibrationMs`: a faster host keeps the base. */
export function hostBound(baseMs, calibrationMs) {
  return Math.round(baseMs * Math.max(1, calibrationMs / CALIBRATION_REFERENCE_MS));
}
