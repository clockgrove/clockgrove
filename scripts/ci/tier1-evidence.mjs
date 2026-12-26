#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { psql, psqlQuery, withDisposableDatabase } from "../database/lib.mjs";

const root = path.resolve(import.meta.dirname, "../..");
export const ARTIFACT = "tier1-evidence";
// runtime.yml's evidence of every tier 0 runtime file after merge (issue 1142), read the same way.
export const TIER0_ARTIFACT = "tier0-evidence";

export function readEvidence(directory) {
  const reports = [];
  const unavailable = [];
  const shares = new Map();
  let metadata;
  function visit(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.name.endsWith(".json")) {
        try {
          const value = JSON.parse(readFileSync(file, "utf8"));
          if (entry.name === "versions.json") {
            metadata = value;
            if (value.share)
              shares.set(value.share.index, existsSync(path.join(current, "runtime.json")));
          } else if (Array.isArray(value.testResults)) reports.push(value);
          else unavailable.push(`${path.relative(directory, file)} has no runner results`);
        } catch {
          unavailable.push(`${path.relative(directory, file)} is unreadable or incomplete JSON`);
        }
      }
    }
  }
  visit(directory);
  // A share the step limit stopped leaves its versions and no results; a lost one leaves nothing.
  for (let index = 1; index <= (metadata?.share?.count ?? 0); index++)
    if (!shares.get(index))
      unavailable.push(
        `share ${index} of ${metadata.share.count} left no ${shares.has(index) ? "runtime results" : "evidence"}`,
      );
  return {
    versions: metadata?.versions ?? {},
    ...(unavailable.length ? { unavailable } : {}),
    report: {
      testResults: reports
        .flatMap((report) => report.testResults)
        .map((file) => ({
          ...file,
          name:
            metadata?.root && file.name.startsWith(`${metadata.root}/`)
              ? file.name.slice(metadata.root.length + 1)
              : file.name,
        })),
    },
  };
}

export async function captureVersions() {
  const versions = {
    node: process.version,
    pnpm: spawnSync("pnpm", ["--version"], { encoding: "utf8" }).stdout?.trim() || null,
  };
  try {
    await withDisposableDatabase(async ({ tools, environment }) => {
      versions.postgresql = (await psqlQuery(tools, environment, "SHOW server_version")).trim();
      await psql(tools, environment, "CREATE EXTENSION vector");
      versions.pgvector = (
        await psqlQuery(
          tools,
          environment,
          "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
        )
      ).trim();
    });
  } catch (error) {
    console.error(`Toolchain evidence unavailable: ${error.message}`);
  }
  return versions;
}

/** `--share=2/3` as `{ index, count }`; undefined without one, which runs all of tier 1. */
export function parseShare(argument) {
  if (argument === undefined) return undefined;
  const [index, count] = (/^--share=(\d+)\/(\d+)$/u.exec(argument) ?? []).slice(1).map(Number);
  if (!(index >= 1 && index <= count))
    throw new Error("usage: node scripts/ci/tier1-evidence.mjs [--share=<index>/<count>]");
  return { index, count };
}

/** Tier 1, or one share of it: the first share runs the package suites, each its runtime files. */
export async function runTier1(share) {
  const workspaces = [
    ".",
    ...["packages", "apps"].flatMap((parent) =>
      readdirSync(path.join(root, parent), { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isDirectory() && existsSync(path.join(root, parent, entry.name, "package.json")),
        )
        .map((entry) => `${parent}/${entry.name}`),
    ),
  ];
  for (const workspace of workspaces) {
    const directory = path.join(root, workspace, ".tier1-evidence");
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { recursive: true });
  }
  // Beside the suites, which need none of it.
  const recorded = captureVersions().then((versions) =>
    writeFileSync(
      path.join(root, ".tier1-evidence/versions.json"),
      JSON.stringify({ root, versions, ...(share && { share }) }),
    ),
  );
  const environment = { ...process.env, CLOCKGROVE_TEST_TIER: "1" };
  const run = (args) =>
    new Promise((resolve) => {
      const child = spawn("pnpm", args, { cwd: root, env: environment, stdio: "inherit" });
      child.on("error", () => resolve(1));
      child.on("close", (status) => resolve(status ?? 1));
    });
  // The package suites (one package at a time) run beside the runtime suite: a native lane uses
  // about one CPU (0.8–1.2 CPU-seconds a second), so its two lanes leave CI's four CPUs room, and
  // tier 1 takes the runtime suite's time, not the sum (issue 1191).
  // `--only` runs the test tasks without the `check` (tsc --noEmit) and `transit` (no script) they
  // depend on: neither writes a file a test reads, and the merge queue's Quality checks share ran
  // `pnpm check` on this very commit, so repeating 14 type-checks here only slows the journeys.
  // Force execution: Turbo's test cache stores no JSON outputs. Continue independent suites on red.
  const packageSuites = [
    "exec",
    "turbo",
    "run",
    "test",
    "--only",
    "--cache-dir=.turbo/cache",
    "--concurrency=25%",
    "--force",
    "--continue=always",
    "--",
    "--passWithNoTests",
    "--reporter=default",
    "--reporter=json",
    "--outputFile=.tier1-evidence/runner.json",
  ];
  const [packages, runtime] = await Promise.all([
    (share?.index ?? 1) === 1 ? run(packageSuites) : 0,
    run([
      "exec",
      "vitest",
      "run",
      "--config",
      "apps/runtime/vitest.runtime.config.ts",
      "--reporter=default",
      "--reporter=json",
      `--outputFile=${path.join(root, ".tier1-evidence/runtime.json")}`,
      ...(share ? [`--shard=${share.index}/${share.count}`] : []),
    ]),
    recorded,
  ]);
  return packages || runtime;
}

/** Every tier 0 runtime file, as a bare `pnpm run test:runtime` runs them, with tier 1's evidence. */
export async function runRuntimeTier0() {
  const directory = path.join(root, `.${TIER0_ARTIFACT}`);
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  const versions = await captureVersions();
  writeFileSync(path.join(directory, "versions.json"), JSON.stringify({ root, versions }));
  const run = spawnSync(
    "pnpm",
    [
      ...["run", "test:runtime", "--reporter=default", "--reporter=json"],
      `--outputFile=${path.join(directory, "runtime.json")}`,
    ],
    { cwd: root, env: { ...process.env, CLOCKGROVE_TEST_TIER: "0" }, stdio: "inherit" },
  );
  return run.status ?? 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--versions") console.log(JSON.stringify(await captureVersions()));
  else if (process.argv[2] === "--runtime-tier0") process.exitCode = await runRuntimeTier0();
  else process.exitCode = await runTier1(parseShare(process.argv[2]));
}
