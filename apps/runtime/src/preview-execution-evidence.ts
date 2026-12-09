import { InspectionIntegrityError, retainedTraces } from "@clockgrove/application";
import type { CommandId, PreviewDispatchIntents } from "@clockgrove/contracts";
import { recordedWhyTraces } from "./inspector.js";

export function recordedExecutionWork(
  commandId: CommandId,
  committedEvents: number,
  delta: unknown,
) {
  const traces = recordedWhyTraces(
    commandId,
    retainedTraces(commandId, { projectionDelta: delta }),
  );
  return {
    committedEvents,
    retainedRoutineDecisions: traces.status === "available" ? traces.drafts.length : null,
  };
}

/** Only paired physical advances record these counters. Earlier receipts retain their original bytes. */
export function recordedWindowDraws(commandId: CommandId, delta: unknown): string | null {
  if (!delta || typeof delta !== "object" || !("previewRandomDraws" in delta)) return null;
  const pair = delta.previewRandomDraws;
  if (
    pair &&
    typeof pair === "object" &&
    "before" in pair &&
    "after" in pair &&
    typeof pair.before === "string" &&
    typeof pair.after === "string" &&
    /^(0|[1-9][0-9]*)$/u.test(pair.before) &&
    /^(0|[1-9][0-9]*)$/u.test(pair.after)
  ) {
    const draws = BigInt(pair.after) - BigInt(pair.before);
    if (draws >= 0n) return draws.toString();
  }
  throw new InspectionIntegrityError(commandId, "traces");
}

export function recordedDispatchIntents(
  commandId: CommandId,
  delta: unknown,
): PreviewDispatchIntents | null {
  if (!delta || typeof delta !== "object" || !("previewDispatchIntents" in delta)) return null;
  const saved = delta.previewDispatchIntents;
  if (!saved || typeof saved !== "object") throw new InspectionIntegrityError(commandId, "events");
  const count = (key: keyof PreviewDispatchIntents) => {
    const value = (saved as Record<string, unknown>)[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
      throw new InspectionIntegrityError(commandId, "events");
    return value;
  };
  return {
    "world-reactions": count("world-reactions"),
    "cognitive-indexing": count("cognitive-indexing"),
    "external-effects": count("external-effects"),
  };
}
