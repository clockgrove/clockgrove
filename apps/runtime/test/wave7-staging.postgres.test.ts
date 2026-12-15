import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

it("waits at the fork and retries a completed preview without certifying a local redeploy", async () => {
  const cwd = path.resolve(import.meta.dirname, "../../..");
  const env = { ...process.env };
  delete env.CLOCKGROVE_CLOUD_ENVIRONMENT;
  const run = async (command: string) => {
    const out = await mkdtemp(path.join(tmpdir(), "wave7-staging-"));
    try {
      await promisify(execFile)("pnpm", [command, "--out", out], { cwd, env });
      return JSON.parse(await readFile(path.join(out, "wave7.json"), "utf8"));
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  };
  const start = await run("qualify:wave7:start:staging");
  expect(start).toEqual({
    status: "hosted only",
    applicationRunId: expect.stringMatching(/^wave7-[a-f0-9]{40}$/u),
    branchTimelineId: expect.stringMatching(/^branch:/u),
    revision: 4,
    state: "preview_applying",
    previewReceipts: [],
    promotionReceipts: [],
  });
  const before = Date.now();
  const finish = await run("qualify:wave7:staging");
  expect(finish).toEqual({
    ...start,
    revision: 5,
    state: "preview_ready",
    previewCompletedAt: expect.any(String),
    previewReceipts: [expect.any(String)],
  });
  expect(Date.parse(finish.previewCompletedAt)).toBeGreaterThanOrEqual(before);
  expect(Date.parse(finish.previewCompletedAt)).toBeLessThanOrEqual(Date.now());
});
