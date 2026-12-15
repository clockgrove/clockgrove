import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("binds a waiting preview to HEAD and resumes without certifying a local redeploy", async () => {
  const cwd = path.resolve(import.meta.dirname, "../../..");
  const { CLOCKGROVE_CLOUD_ENVIRONMENT: _target, ...env } = process.env;
  const options = { cwd, env, encoding: "utf8" } as const;
  const candidate = execFileSync("git", ["rev-parse", "HEAD"], options).trim();
  const marker = `wave8-${candidate}-local`;
  const out = await mkdtemp(path.join(tmpdir(), "wave8-start-"));
  try {
    const child = spawnSync("pnpm", ["qualify:wave8:start:staging", "--out", out], options);
    expect(child.status).toBe(1);
    expect(child.stdout, child.stderr).toContain("Wave 8 start: hosted only");
    expect(await readdir(out)).toEqual(["wave8.json"]);
    const start = JSON.parse(await readFile(path.join(out, "wave8.json"), "utf8"));
    expect(start).toEqual({
      candidate,
      deploy: null,
      marker,
      status: "hosted only",
      preview: {
        applicationRunId: marker,
        branchTimelineId: expect.stringMatching(/^branch:/u),
        revision: 4,
        state: "preview_applying",
        previewReceipts: [],
        promotionReceipts: [],
      },
    });
    const finish = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { wave8Continuity } from "./scripts/ci/wave8-continuity.mjs";
      console.log(JSON.stringify(await wave8Continuity("resume")));
    `,
      ],
      options,
    );
    expect(JSON.parse(finish.trim().split("\n").at(-1) ?? "")).toEqual({
      ...start,
      preview: {
        ...start.preview,
        revision: 5,
        state: "preview_ready",
        previewCompletedAt: expect.any(String),
        previewReceipts: [expect.any(String)],
      },
    });
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});
