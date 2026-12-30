// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 3
// test-claim: The Wave 6 staging command measures exact retrieval on runtime PostgreSQL without
//   certifying a local run as hosted.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("measures both Wave 6 retrieval baselines locally without certifying staging", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "wave6-staging-"));
  try {
    const env = { ...process.env };
    delete env.CLOCKGROVE_CLOUD_ENVIRONMENT;
    await promisify(execFile)("pnpm", ["qualify:wave6:staging", "--out", out], {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      env,
    });
    const report = JSON.parse(await readFile(path.join(out, "wave6.json"), "utf8"));
    const baseline = { recall: 1, latencyMs: expect.any(Number) };
    expect(report).toEqual({
      status: "hosted only",
      baselines: { fts: baseline, pgvector: baseline },
    });
    expect(report.baselines.fts.latencyMs).toBeGreaterThan(0);
    expect(report.baselines.pgvector.latencyMs).toBeGreaterThan(0);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});
