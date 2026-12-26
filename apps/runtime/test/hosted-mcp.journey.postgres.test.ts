// test-tier: 1
// test-seconds: 21.2
// test-claim: The Wave 5 MCP qualifier records a successful read and completed research without
//   certifying local egress.
// test-reason: A real-stack journey through the local Worker, queue, MCP fixture and PostgreSQL.

import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";

/** Runs a command at the repository's root to its end, whatever its status, beside the other tests. */
const finished = (command: string, args: string[]) =>
  new Promise<{ status: unknown; stdout: string; stderr: string }>((resolve) => {
    const { CLOCKGROVE_CLOUD_ENVIRONMENT: _target, ...env } = process.env;
    const cwd = path.resolve(import.meta.dirname, "../../..");
    execFile(command, args, { cwd, env }, (error, stdout, stderr) =>
      resolve({ status: error ? error.code : 0, stdout, stderr }),
    );
  });

it.concurrent("records the governed lookup and completed research without certifying local egress", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "wave5-mcp-"));
  try {
    const result = await finished("pnpm", ["run", "qualify:wave5:mcp:staging", "--out", out]);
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

it.concurrent("bounds Wave 8 actor research by the reviewed read and records both clocks", async () => {
  const result = await finished(process.execPath, [
    "--input-type=module",
    "--eval",
    `
    import assert from "node:assert/strict";
    import { wave8Mcp, servingEdge } from "./scripts/ci/wave8-mcp.mjs";
    const query = "edge-location:" + crypto.randomUUID();
    const check = (text) => servingEdge({artifactId: "r", text: JSON.stringify({
      trust: "untrusted_evidence", status: "ok", content: [{type:"text", text}],
    })}, "r", query, true);
    assert.equal(check(query + ":SEA"), "SEA");
    assert.throws(() => check("fixture"));
    assert.throws(() => check("edge-location:" + crypto.randomUUID() + ":SEA"));
    const summary = await wave8Mcp({candidate: "a".repeat(40), deploy: null});
    console.log(JSON.stringify(summary));
  `,
  ]);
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
    edgeLocation: null,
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

it("binds the live Worker location to the actor query", async () => {
  const { default: worker } = await import("../local/mcp-fixture-entry.js");
  const query = `edge-location:${crypto.randomUUID()}`;
  const endpoint = new URL("https://mcp-staging.clockgrove.dev/anonymous");
  const client = new Client(
    { name: "wave8-probe", version: "1.0.0" },
    { versionNegotiation: { mode: "legacy" } },
  );
  try {
    await client.connect(
      new StreamableHTTPClientTransport(endpoint, {
        fetch: (url, init) =>
          worker.fetch(Object.assign(new Request(url, init), { cf: { colo: "SEA" } }), {
            MCP_FIXTURE_ORIGIN: endpoint.origin,
          }),
      }),
    );
    expect(client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
    const result = await client.callTool({ name: "lookup", arguments: { query } });
    expect(result.isError).not.toBe(true);
    expect(result.content).toEqual([{ type: "text", text: `${query}:SEA` }]);
  } finally {
    await client.close();
  }
}, 30_000);
