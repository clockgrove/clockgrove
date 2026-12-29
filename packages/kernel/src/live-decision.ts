// package-export: *

import { canonicalSerialize } from "./canonical.js";

/** The engine owns both the menu and the effects behind its keys. */
export interface LiveDecisionPoint {
  readonly pointId: string;
  readonly actorId: string;
  readonly options: readonly { readonly key: string; readonly description: string }[];
  readonly fallback: string;
}

export interface LiveDecisionRecord extends LiveDecisionPoint {
  readonly status: "picked" | "invalid" | "unavailable" | "off" | "budget";
  readonly modelChoice: string | null;
  readonly choice: string;
}

export function resolveLiveDecision(
  point: LiveDecisionPoint,
  answer: string | null | undefined | { readonly status: "budget" },
): LiveDecisionRecord {
  const keys = new Set(point.options.map((option) => option.key));
  if (keys.size !== point.options.length || !keys.has(point.fallback))
    throw new Error("Invalid decision menu");
  if (typeof answer === "string" && keys.has(answer))
    return { ...point, status: "picked", modelChoice: answer, choice: answer };
  // Never persist untrusted text outside the engine's vocabulary.
  const status =
    answer === undefined
      ? "off"
      : answer === null
        ? "unavailable"
        : typeof answer === "object" && answer.status === "budget"
          ? "budget"
          : "invalid";
  return { ...point, status, modelChoice: null, choice: point.fallback };
}

export function replayLiveDecision(
  point: LiveDecisionPoint,
  record: LiveDecisionRecord,
): LiveDecisionRecord {
  const fixed = resolveLiveDecision(point, undefined);
  const actual =
    record.status === "picked"
      ? resolveLiveDecision(point, record.modelChoice)
      : { ...fixed, status: record.status };
  if (
    !["picked", "off", "unavailable", "invalid", "budget"].includes(record.status) ||
    canonicalSerialize(actual) !== canonicalSerialize(record)
  )
    throw new Error("Inconsistent decision journal");
  return actual;
}
