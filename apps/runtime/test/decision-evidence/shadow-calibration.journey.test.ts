import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const rec = (
  point: string,
  caseId: string,
  signature: string,
  status: string,
  label: string | null,
  confidenceBp: number | null,
  latencyMs: number | null = null,
  costMicrousd: number | null = null,
) => ({
  point,
  model: "m",
  caseId,
  signature,
  status,
  label,
  expected: "x",
  confidenceBp,
  latencyMs,
  costMicrousd,
});
const records = [
  rec("wake-triage", "w1", "mixed", "picked", "x", 9500, 100, 10),
  rec("wake-triage", "w2", "s2", "picked", "x", 9500, 200, 10),
  rec("wake-triage", "w3", "s3", "picked", "x", 9500, 300, 10),
  rec("wake-triage", "w4", "s4", "picked", "x", 9500, 400, 10),
  // The single wrong answer, the only record a move from 6500 to 9000 would flip.
  rec("wake-triage", "w5", "mixed", "picked", "y", 7200, 500, 10),
  rec("wake-triage", "w6", "s6", "cant-tell", "cant_tell", 9900, 50, 10),
  rec("wake-triage", "w7", "s7", "failed", null, null),
  ...[7000, 7500, 8000].map((bp, i) =>
    rec("moderation-shadow", `m${i}`, `a${i}`, "picked", "y", bp),
  ),
  ...[1, 2, 3].map((i) => rec("moderation-shadow", `n${i}`, `b${i}`, "picked", "x", 9500)),
];

it("calibrates confidence cuts from logged shadow records through the offline command", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "shadow-calibration-"));
  try {
    const input = path.join(directory, "data.json");
    const output = path.join(directory, "calibration.json");
    const run = (...args: string[]) =>
      spawnSync(process.execPath, ["scripts/shadow-calibration.mjs", "--output", output, ...args], {
        cwd: root,
        encoding: "utf8",
        timeout: 60_000,
      });
    const cuts = ["--input", input, "--candidate-cuts", "6500,9000", "--min-evidence", "3"];
    await writeFile(input, JSON.stringify({ records: [{ ...records[0], confidenceBp: "high" }] }));
    expect(run(...cuts).status).toBe(2);
    await writeFile(input, JSON.stringify({ measurement: "live", records }));
    const result = run(...cuts);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(await readFile(output, "utf8"));
    expect(report).toMatchObject({
      schemaVersion: 1,
      kind: "clockgrove.shadow-calibration",
      measurement: "live",
    });
    const [wake, moderation] = report.calibration.points;
    expect(wake.statuses).toEqual({ "cant-tell": 1, failed: 1, picked: 5 });
    expect(wake.cuts).toEqual([
      {
        cut: 6500,
        statuses: { "cant-tell": 1, failed: 1, picked: 5 },
        answered: 5,
        agreeing: 4,
        agreement: 0.8,
        coverage: 5 / 7,
        latencyMs: { n: 5, meanMs: 300, p50Ms: 300, p95Ms: 500 },
        cost: { knownMicrousd: 60, unknownCalls: 1, perAnsweredMicrousd: 12 },
        recurringBelowCut: 0,
      },
      {
        cut: 9000,
        statuses: { "cant-tell": 1, failed: 1, "low-confidence": 1, picked: 4 },
        answered: 4,
        agreeing: 4,
        agreement: 1,
        coverage: 4 / 7,
        latencyMs: { n: 4, meanMs: 250, p50Ms: 200, p95Ms: 400 },
        cost: { knownMicrousd: 60, unknownCalls: 1, perAnsweredMicrousd: 15 },
        recurringBelowCut: 1,
      },
    ]);
    // 9000 agrees best, but one record (not the can't-tell at 9900 or the failure) backs the move.
    expect(wake.recommendation).toEqual({
      cut: 6500,
      basis: "change-not-backed",
      candidate: 9000,
      flipped: 1,
    });
    // Listed though it falls below 9000: one signature, two labels.
    expect(wake.signatures.recurring).toEqual([
      { signature: "mixed", count: 2, statuses: { picked: 2 }, labels: { x: 1, y: 1 } },
    ]);
    // Three wrong answers between 6500 and 9000 meet the minimum evidence of three.
    expect(moderation.recommendation).toEqual({ cut: 9000, basis: "measured", flipped: 3 });
    expect(moderation.cuts.map((row: { agreement: number }) => row.agreement)).toEqual([0.5, 1]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
