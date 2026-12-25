// test-tier: 2
// test-seconds: 180
// test-claim: The Wave 8 finish command resumes a preview, checks deployed replay and Journal
//   goldens and records four candidate-bound probes without awarding local staging credit
// test-reason: The four fixture probes include the months-fast-forward Journal replay against
//   PostgreSQL.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

let out: string;
let candidate: string;
const read = async (file: string) => JSON.parse(await readFile(path.join(out, file), "utf8"));

// Run the months-fast-forward Journal replay once within the product journey's 20-minute budget.
beforeAll(async () => {
  const cwd = path.resolve(import.meta.dirname, "../../..");
  const { CLOCKGROVE_CLOUD_ENVIRONMENT: _target, ...env } = process.env;
  const options = { cwd, env, encoding: "utf8" } as const;
  candidate = execFileSync("git", ["rev-parse", "HEAD"], options).trim();
  out = await mkdtemp(path.join(tmpdir(), "wave8-finish-"));
  const child = spawnSync("pnpm", ["qualify:wave8:staging", "--out", out], options);
  expect(child.status).toBe(1);
  expect(child.stdout, child.stderr).toContain("Wave 8 finish: hosted only");
}, 20 * 60_000);

afterAll(async () => {
  if (out) await rm(out, { recursive: true, force: true });
});

it(
  "checks Worker and Journal goldens together without certifying a local run",
  async () => {
    const result = await read("scenarios.json");
    expect(result).toMatchObject({
      name: "scenarios",
      candidate,
      deploy: null,
      status: "hosted only",
      assertions: 195,
    });
    expect(
      result.journal.flatMap((entry: { plans: { receipts: number }[] }) =>
        entry.plans.map(({ receipts }) => receipts),
      ),
    ).toEqual([17, 12, 10, 37, 171, 133, 76, 76, 22, 139, 334, 334, 7, 9, 4]);
    expect(
      result.journal.map((entry: { scenario: string; plans: { kernelCalls: number }[] }) => [
        entry.scenario,
        ...entry.plans.map((plan) => plan.kernelCalls),
      ]),
    ).toEqual([
      ["favorite-snack-house", 17],
      ["rain-shelter-comfort", 12, 10],
      ["food-decay-and-conservation", 36],
      ["cedar-growth", 171, 133],
      ["birth-and-parentage", 76, 76],
      ["social-learning", 22],
      ["death-and-successor", 139],
      ["months-fast-forward", 334, 334],
      ["differential-perception", 7],
      ["mirror-room-traces", 9],
      ["weathered-rock", 4],
    ]);
  },
  20 * 60_000,
);

it(
  "resumes the preview and records all four Wave 8 probes without awarding local staging credit",
  async () => {
    expect((await readdir(out)).sort()).toEqual([
      "demo.json",
      "mcp.json",
      "observation.json",
      "scenarios.json",
      "wave8.json",
    ]);
    const status = "hosted only";
    const identity = { candidate, deploy: null, status };
    const ids = [
      "favorite-snack-house",
      "rain-shelter-comfort",
      "food-decay-and-conservation",
      "cedar-growth",
      "birth-and-parentage",
      "social-learning",
      "death-and-successor",
      "months-fast-forward",
      "differential-perception",
      "non-raccoon-conformance",
    ];
    const marker = `wave8-${candidate}-local`;
    const summary = await read("wave8.json");
    expect(summary).toMatchObject({
      ...identity,
      marker,
      preview: { applicationRunId: marker, revision: 5, state: "preview_ready" },
    });
    expect(summary.items).toEqual({
      scenarios: { status, evidence: "scenarios.json", ids },
      demo: { status, evidence: "demo.json" },
      observation: { status, evidence: "observation.json" },
      mcp: { status, evidence: "mcp.json" },
    });
    for (const [name, outcome] of Object.entries({
      scenarios: { ids, assertions: 195, journal: expect.any(Array) },
      demo: { calls: 0 },
      observation: { requests: 0, rainIntensity: 5000 },
      mcp: { calls: 1, edgeLocation: null },
    })) {
      expect(await read(`${name}.json`)).toMatchObject({ ...identity, name, ...outcome });
    }
  },
  20 * 60_000,
);
