import type { ModelCallRecord } from "@clockgrove/model-gateway";

type Quantity = number | string;

interface Counts {
  knownCostMicrousd: Quantity;
  calls: Quantity;
  unknownCalls: Quantity;
  inputTokens: Quantity;
  outputTokens: Quantity;
  cachedInputTokens: Quantity;
  cacheWriteInputTokens: Quantity;
  reasoningTokens: Quantity;
}

export interface CostRow extends Counts {
  day: string;
  actorId: string | null;
  feature: string;
}

type Total = Counts & { lowerBound: boolean };
interface Breakdown {
  total: Total;
  byActor: (Total & { actorId: string | null })[];
  byFeature: (Total & { feature: string })[];
}
export type CostTotals = Breakdown | { days: (Breakdown & { day: string })[] };

function empty(): Total {
  return {
    knownCostMicrousd: 0,
    calls: 0,
    unknownCalls: 0,
    lowerBound: false,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    reasoningTokens: 0,
  };
}

// Preserve exact sums even when client quantities exceed JSON's safe integer range.
function sum(a: Quantity, b: Quantity): Quantity {
  const value = BigInt(a) + BigInt(b);
  return value > Number.MAX_SAFE_INTEGER ? String(value) : Number(value);
}

function add(total: Total, counts: Counts) {
  total.calls = sum(total.calls, counts.calls);
  total.unknownCalls = sum(total.unknownCalls, counts.unknownCalls);
  total.lowerBound = total.unknownCalls !== 0;
  total.knownCostMicrousd = sum(total.knownCostMicrousd, counts.knownCostMicrousd);
  total.inputTokens = sum(total.inputTokens, counts.inputTokens);
  total.outputTokens = sum(total.outputTokens, counts.outputTokens);
  total.cachedInputTokens = sum(total.cachedInputTokens, counts.cachedInputTokens);
  total.cacheWriteInputTokens = sum(total.cacheWriteInputTokens, counts.cacheWriteInputTokens);
  total.reasoningTokens = sum(total.reasoningTokens, counts.reasoningTokens);
}

function bucket<K, T>(groups: Map<K, T>, key: K, create: () => T): T {
  const existing = groups.get(key);
  if (existing !== undefined) return existing;
  const result = create();
  groups.set(key, result);
  return result;
}

function breakdown() {
  const total = empty();
  const actors = new Map<string | null, Total>();
  const features = new Map<string, Total>();
  function actor(row: Counts & { actorId: string | null }) {
    add(bucket(actors, row.actorId, empty), row);
  }
  function feature(row: Counts & { feature: string }) {
    add(bucket(features, row.feature, empty), row);
  }
  return {
    append(row: CostRow) {
      add(total, row);
      actor(row);
      feature(row);
    },
    merge(value: Breakdown) {
      add(total, value.total);
      value.byActor.forEach(actor);
      value.byFeature.forEach(feature);
    },
    result(): Breakdown {
      return {
        total,
        byActor: [...actors.keys()].sort().map((actorId) => ({ actorId, ...actors.get(actorId)! })),
        byFeature: [...features.keys()]
          .sort()
          .map((feature) => ({ feature, ...features.get(feature)! })),
      };
    },
  };
}

function daily() {
  const groups = new Map<string, ReturnType<typeof breakdown>>();
  return {
    forDay: (day: string) => bucket(groups, day, breakdown),
    result: () => ({
      days: [...groups.keys()].sort().map((day) => ({ day, ...groups.get(day)!.result() })),
    }),
  };
}

export function costTotals(rows: Iterable<CostRow>, groupBy: "world" | "day"): CostTotals {
  if (groupBy === "day") {
    const days = daily();
    for (const row of rows) days.forDay(row.day).append(row);
    return days.result();
  }
  const all = breakdown();
  for (const row of rows) all.append(row);
  return all.result();
}

export function mergeCostTotals(a: CostTotals, b: CostTotals): CostTotals {
  if ("days" in a && "days" in b) {
    const days = daily();
    for (const group of [...a.days, ...b.days]) days.forDay(group.day).merge(group);
    return days.result();
  }
  if ("days" in a || "days" in b) throw new Error("model cost grouping mismatch");
  const all = breakdown();
  all.merge(a);
  all.merge(b);
  return all.result();
}

// Client USD can exceed the safe integer range after scaling. Round the submitted
// decimal once per call, even when its JSON representation uses an exponent.
export function microdollars(usd: number) {
  const [amount, exponent] = String(usd).split("e");
  const [whole, fraction = ""] = amount!.split(".");
  const places = Number(exponent ?? 0) + 6 - fraction.length;
  const digits = BigInt(whole + fraction);
  const unit = 10n ** BigInt(Math.abs(places));
  const rounded = places >= 0 ? digits * unit : (digits + unit / 2n) / unit;
  return rounded <= Number.MAX_SAFE_INTEGER ? Number(rounded) : rounded.toString();
}

/** What one call used, as `settle_space_usage` adds it; a quantity a route did not report is unknown. */
export function talkUsage(record: ModelCallRecord): TalkUsage {
  const sum = (pick: (attempt: ModelCallRecord["attempts"][number]) => number | null) =>
    record.attempts.reduce<number | null>((total, attempt) => {
      const value = pick(attempt);
      return total === null || value === null ? null : total + value;
    }, 0);
  return {
    // A skipped route or a missing key sends nothing.
    calls: record.attempts.filter(
      (attempt) =>
        attempt.outcome !== "skipped_breaker_open" && attempt.outcome !== "credential_missing",
    ).length,
    inputTokens: sum((attempt) => attempt.inputTokens),
    outputTokens: sum((attempt) => attempt.outputTokens),
  };
}

export interface TalkUsage {
  readonly calls: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
}

/** A call admission let through, or held, but never made. */
export const NO_CALL: TalkUsage = { calls: 0, inputTokens: 0, outputTokens: 0 };
