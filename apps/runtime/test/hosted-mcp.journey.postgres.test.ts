import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("records the governed lookup and completed research without certifying local egress", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "wave5-mcp-"));
  const { CLOCKGROVE_CLOUD_ENVIRONMENT: _target, ...env } = process.env;
  try {
    const result = spawnSync("pnpm", ["run", "qualify:wave5:mcp:staging", "--out", out], {
      cwd: path.resolve(import.meta.dirname, "../../.."),
      encoding: "utf8",
      env,
    });
    expect(result.status).toBe(1);
    expect(result.stdout, result.stderr).toContain("Hosted MCP egress: hosted only");
    expect(await readdir(out)).toEqual(["wave5-mcp.json"]);
    expect(JSON.parse(await readFile(path.join(out, "wave5-mcp.json"), "utf8"))).toEqual({
      environment: "local",
      global_fetch_strictly_public: "hosted only",
      noOwnZoneShortcuts: "hosted only",
      lookup: "passed",
      research: "passed",
    });
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 60_000);
