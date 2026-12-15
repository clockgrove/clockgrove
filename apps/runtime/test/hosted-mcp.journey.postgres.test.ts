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

it("bounds Wave 8 actor research by the reviewed read and records both clocks", () => {
  const { CLOCKGROVE_CLOUD_ENVIRONMENT: _target, ...env } = process.env;
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import { wave8Mcp } from "./scripts/ci/wave8-mcp.mjs";
    const summary = await wave8Mcp({candidate: "a".repeat(40), deploy: null});
    console.log(JSON.stringify(summary));
  `,
    ],
    {
      cwd: path.resolve(import.meta.dirname, "../../.."),
      encoding: "utf8",
      env,
    },
  );
  expect(result.status, result.stderr).toBe(0);
  const clock = { wallTime: expect.any(String), simulationMs: expect.stringMatching(/^\d+$/u) };
  const { grantId, costMicrousd, queueLatencyMs, ...evidence } = JSON.parse(
    result.stdout.trim().split("\n").at(-1) ?? "",
  );
  if (grantId !== null) expect(grantId).toEqual(expect.any(String));
  if (costMicrousd !== null) expect(costMicrousd).toBeLessThanOrEqual(250000);
  if (queueLatencyMs !== null) expect(queueLatencyMs).toBeGreaterThanOrEqual(0);
  expect(evidence).toEqual({
    name: "mcp",
    candidate: "a".repeat(40),
    deploy: null,
    status: "hosted only",
    actorId: "beacon.master",
    source: "https://mcp.fixture.clockgrove.test/anonymous",
    pin: { candidateId: "lookup", protocolVersion: "2025-11-25", schemaHash: expect.any(String) },
    constraints: { callsPerTurn: 1, effectClasses: ["read"], budgetMicrousd: 250000 },
    calls: 1,
    causalRoot: expect.any(String),
    callId: expect.any(String),
    resultArtifactId: expect.any(String),
    recordedAt: expect.any(String),
    before: clock,
    after: clock,
  });
}, 60_000);
