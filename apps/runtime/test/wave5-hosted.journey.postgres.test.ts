// test-tier: 1
// test-seconds: 14
// test-claim: The Wave 5 qualifier reaches the fixture scene and private conversation over the
//   runtime without certifying hosted eviction.
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface) runs after each merge
//   to main.

import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "pg";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript command has no declarations.
import { checkpoint } from "../../../scripts/ci/qualify-wave5-staging.mjs";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";

it("resumes the fixture scene and verifies a private conversation without certifying hosted eviction", async () => {
  const out = await mkdtemp(path.join(tmpdir(), "wave5-local-"));
  const { CLOCKGROVE_CLOUD_ENVIRONMENT: _target, ...env } = process.env;
  const run = async (phase: "start" | "finish") => {
    const command = phase === "start" ? "qualify:wave5:start:staging" : "qualify:wave5:staging";
    const result = spawnSync("pnpm", ["run", command, "--out", out], {
      cwd: path.resolve(import.meta.dirname, "../../.."),
      encoding: "utf8",
      env,
    });
    expect(result.status).toBe(1);
    expect(result.stdout, result.stderr).toContain("Scene hibernation and redeploy: hosted only");
    return JSON.parse(await readFile(path.join(out, `wave5-${phase}.json`), "utf8"));
  };
  try {
    const start = await run("start");
    expect(start).toEqual({
      phase: "start",
      environment: "local",
      revision: expect.stringMatching(/^\d+$/u),
      hibernation: "hosted only",
    });
    expect(await run("finish")).toEqual({
      phase: "finish",
      environment: "local",
      revision: start.revision,
      hibernation: "hosted only",
      conversation: "passed",
    });
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}, 240_000);

it("carries only the last matching start across a later staging deployment", async () => {
  await withDisposableDatabase(
    async (fixture: {
      tools: unknown;
      environment: Record<string, string>;
      withLoopbackTransport<T>(use: (port: number) => Promise<T>): Promise<T>;
    }) => {
      await applyMigrations(fixture.tools, fixture.environment);
      await fixture.withLoopbackTransport(async (port) => {
        const { PGUSER, PGDATABASE, PGPASSWORD } = fixture.environment;
        const client = new Client({
          host: "127.0.0.1",
          port,
          user: PGUSER,
          database: PGDATABASE,
          password: PGPASSWORD,
        });
        await client.connect();
        try {
          await client.query("SET ROLE clockgrove_migrator");
          const scope = { worldId: "fixture" };
          const first = {
            commit: "a".repeat(40),
            runId: "42",
            completedAt: "2026-12-15T00:00:00Z",
          };
          const next = { ...first, completedAt: "2026-12-15T01:00:00Z" };
          await expect(checkpoint(client, scope, first)).rejects.toThrow("before redeploy");
          const attachmentId = crypto.randomUUID();
          await checkpoint(client, scope, first, {
            redeploy: next,
            revision: "1",
            attachmentId: crypto.randomUUID(),
          });
          await checkpoint(client, scope, first, { revision: "2", attachmentId, redeploy: next });
          await expect(checkpoint(client, scope, first)).rejects.toThrow("before redeploy");
          await expect(
            checkpoint(client, scope, { ...next, commit: "b".repeat(40) }),
          ).rejects.toThrow("before redeploy");
          await expect(checkpoint(client, scope, { ...next, runId: "43" })).rejects.toThrow(
            "before redeploy",
          );
          await expect(
            checkpoint(client, scope, { ...next, completedAt: "2026-12-15T02:00:00Z" }),
          ).rejects.toThrow("before redeploy");
          await expect(checkpoint(client, scope, next)).resolves.toEqual({
            runId: "42",
            completedAt: new Date(first.completedAt),
            revision: "2",
            attachmentId,
          });
        } finally {
          await client.end();
        }
      });
    },
  );
});
