import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it(
  "resumes the preview and records all four Wave 8 probes without awarding local staging credit",
  async () => {
    const cwd = path.resolve(import.meta.dirname, "../../..");
    const { CLOCKGROVE_CLOUD_ENVIRONMENT: _target, ...env } = process.env;
    const options = { cwd, env, encoding: "utf8" } as const;
    const candidate = execFileSync("git", ["rev-parse", "HEAD"], options).trim();
    const out = await mkdtemp(path.join(tmpdir(), "wave8-finish-"));
    const read = async (file: string) => JSON.parse(await readFile(path.join(out, file), "utf8"));
    try {
      const child = spawnSync("pnpm", ["qualify:wave8:staging", "--out", out], options);
      expect(child.status).toBe(1);
      expect(child.stdout, child.stderr).toContain("Wave 8 finish: hosted only");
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
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  },
  // Match the product journey's budget for the months-fast-forward Journal replay.
  20 * 60_000,
);
