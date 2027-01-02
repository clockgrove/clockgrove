export interface ShadowCalibrationRecord {
  point: string;
  model: string;
  caseId: string;
  signature: string;
  /** "picked" | "low-confidence" | "cant-tell" | "failed" | "over-budget" | "skipped" */
  status: string;
  label: string | null;
  expected: string | null;
  confidenceBp: number | null;
  latencyMs: number | null;
  costMicrousd: number | null;
}

export interface ShadowCalibrationOptions {
  candidateCuts?: readonly number[];
  minEvidence?: number;
  tolerance?: number;
  currentCuts?: Readonly<Record<string, number>>;
}

export interface ShadowCalibrationCutRow {
  cut: number;
  statuses: Record<string, number>;
  answered: number;
  agreeing: number;
  agreement: number | null;
  coverage: number;
  latencyMs: { n: number; meanMs: number | null; p50Ms: number | null; p95Ms: number | null };
  cost: { knownMicrousd: number; unknownCalls: number; perAnsweredMicrousd: number | null };
  recurringBelowCut: number;
}

export interface ShadowCalibrationSignature {
  signature: string;
  count: number;
  statuses: Record<string, number>;
  labels: Record<string, number>;
}

export type ShadowCalibrationRecommendation =
  | { cut: number; basis: "insufficient-evidence" }
  | { cut: number; basis: "measured"; flipped: number }
  | { cut: number; basis: "change-not-backed"; candidate: number; flipped: number };

export interface ShadowCalibrationPoint {
  point: string;
  model: string;
  records: number;
  currentCut: number;
  statuses: Record<string, number>;
  cuts: ShadowCalibrationCutRow[];
  signatures: { recurring: ShadowCalibrationSignature[] };
  recommendation: ShadowCalibrationRecommendation;
}

export interface ShadowCalibration {
  schemaVersion: 1;
  candidateCuts: number[];
  minEvidence: number;
  tolerance: number;
  points: ShadowCalibrationPoint[];
}

/** Runtime default in apps/runtime/src/wake-triage.ts and apps/runtime/src/moderation-shadow.ts. */
const DEFAULT_CUT = 6500;
const DEFAULT_CUTS = [5000, 5500, 6000, 6500, 7000, 7500, 8000, 8500, 9000, 9500];

const validCut = (cut: unknown): cut is number =>
  typeof cut === "number" && Number.isInteger(cut) && cut >= 0 && cut <= 10000;

const bump = (map: Map<string, number>, key: string): void => {
  map.set(key, (map.get(key) ?? 0) + 1);
};
const sortedCounts = (map: Map<string, number>): Record<string, number> =>
  Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** Answered at threshold 0: the model gave a label, so a confidence cut decides its status. */
const cutDecided = (r: ShadowCalibrationRecord): boolean =>
  (r.status === "picked" || r.status === "low-confidence") && r.label !== null;

const statusAt = (r: ShadowCalibrationRecord, cut: number): string =>
  cutDecided(r)
    ? r.confidenceBp !== null && r.confidenceBp >= cut
      ? "picked"
      : "low-confidence"
    : r.status;

const nearestRank = (sorted: number[], p: number): number =>
  sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] as number;

export function shadowCalibration(
  records: readonly ShadowCalibrationRecord[],
  options: ShadowCalibrationOptions = {},
): ShadowCalibration {
  const minEvidence = options.minEvidence ?? 5;
  if (!Number.isInteger(minEvidence) || minEvidence < 2) {
    throw new RangeError("minEvidence must be an integer >= 2");
  }
  const tolerance = options.tolerance ?? 0.02;
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1) {
    throw new RangeError("tolerance must be a fraction in [0, 1]");
  }
  const raw = options.candidateCuts ?? DEFAULT_CUTS;
  if (raw.length === 0 || !raw.every(validCut)) {
    throw new RangeError("candidateCuts must be integers in 0..10000");
  }
  const candidateCuts = [...raw].sort((a, b) => a - b);
  if (candidateCuts.some((cut, i) => i > 0 && cut === candidateCuts[i - 1])) {
    throw new RangeError("candidateCuts must be unique");
  }
  const currentCuts = new Map(Object.entries(options.currentCuts ?? {}));
  for (const [point, cut] of currentCuts) {
    if (!validCut(cut))
      throw new RangeError(`currentCuts[${point}] must be an integer in 0..10000`);
  }

  const groups = new Map<string, ShadowCalibrationRecord[]>();
  for (const r of records) {
    const key = JSON.stringify([r.point, r.model]);
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }

  const points = [...groups.values()].map((group): ShadowCalibrationPoint => {
    const { point, model } = group[0] as ShadowCalibrationRecord;
    const currentCut = currentCuts.get(point) ?? DEFAULT_CUT;
    const logged = new Map<string, number>();
    const bySignature = new Map<string, ShadowCalibrationRecord[]>();
    for (const r of group) {
      bump(logged, r.status);
      const sig = bySignature.get(r.signature);
      if (sig) sig.push(r);
      else bySignature.set(r.signature, [r]);
    }
    const recurringGroups = [...bySignature]
      .filter(([, rs]) => rs.length >= 2)
      .sort(([a, x], [b, y]) => y.length - x.length || (a < b ? -1 : a > b ? 1 : 0));
    const recurring = recurringGroups.map(([signature, rs]): ShadowCalibrationSignature => {
      const statuses = new Map<string, number>();
      const labels = new Map<string, number>();
      for (const r of rs) {
        bump(statuses, r.status);
        bump(labels, r.label ?? "none");
      }
      return {
        signature,
        count: rs.length,
        statuses: sortedCounts(statuses),
        labels: sortedCounts(labels),
      };
    });
    let knownMicrousd = 0;
    let unknownCalls = 0;
    for (const r of group) {
      if (r.costMicrousd !== null) knownMicrousd += r.costMicrousd;
      else if (r.status !== "skipped") unknownCalls += 1;
    }

    const cuts = candidateCuts.map((cut): ShadowCalibrationCutRow => {
      const statuses = new Map<string, number>();
      let answered = 0;
      let agreeing = 0;
      let withExpected = 0;
      const latencies: number[] = [];
      for (const r of group) {
        const status = statusAt(r, cut);
        bump(statuses, status);
        if (status !== "picked") continue;
        answered += 1;
        if (r.latencyMs !== null) latencies.push(r.latencyMs);
        if (r.expected !== null) {
          withExpected += 1;
          if (r.label === r.expected) agreeing += 1;
        }
      }
      latencies.sort((a, b) => a - b);
      const n = latencies.length;
      return {
        cut,
        statuses: sortedCounts(statuses),
        answered,
        agreeing,
        agreement: withExpected === 0 ? null : agreeing / withExpected,
        coverage: group.length === 0 ? 0 : answered / group.length,
        latencyMs: {
          n,
          meanMs: n === 0 ? null : latencies.reduce((sum, v) => sum + v, 0) / n,
          p50Ms: n === 0 ? null : nearestRank(latencies, 50),
          p95Ms: n === 0 ? null : nearestRank(latencies, 95),
        },
        cost: {
          knownMicrousd,
          unknownCalls,
          perAnsweredMicrousd: answered === 0 ? null : knownMicrousd / answered,
        },
        recurringBelowCut: recurringGroups.filter(([, rs]) =>
          rs.some((r) => statusAt(r, cut) !== "picked"),
        ).length,
      };
    });

    return {
      point,
      model,
      records: group.length,
      currentCut,
      statuses: sortedCounts(logged),
      cuts,
      signatures: { recurring },
      recommendation: recommend(group, cuts, currentCut, minEvidence, tolerance),
    };
  });

  return { schemaVersion: 1, candidateCuts, minEvidence, tolerance, points };
}

function recommend(
  group: readonly ShadowCalibrationRecord[],
  cuts: readonly ShadowCalibrationCutRow[],
  currentCut: number,
  minEvidence: number,
  tolerance: number,
): ShadowCalibrationRecommendation {
  const qualifying = cuts.filter((row) => row.answered >= minEvidence && row.agreement !== null);
  if (qualifying.length === 0) return { cut: currentCut, basis: "insufficient-evidence" };
  const best = Math.max(...qualifying.map((row) => row.agreement as number));
  // Small epsilon keeps float rounding from excluding a cut exactly at the tolerance edge.
  const candidate = (
    qualifying.find(
      (row) => (row.agreement as number) >= best - tolerance - 1e-12,
    ) as ShadowCalibrationCutRow
  ).cut;
  if (candidate === currentCut) return { cut: currentCut, basis: "measured", flipped: 0 };
  const lo = Math.min(candidate, currentCut);
  const hi = Math.max(candidate, currentCut);
  const flipped = group.filter(
    (r) => cutDecided(r) && r.confidenceBp !== null && r.confidenceBp >= lo && r.confidenceBp < hi,
  ).length;
  if (flipped >= minEvidence) return { cut: candidate, basis: "measured", flipped };
  return { cut: currentCut, basis: "change-not-backed", candidate, flipped };
}
