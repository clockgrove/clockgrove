#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { psql, psqlQuery, withDisposableDatabase } from "../database/lib.mjs";
import { tier1Share } from "../test-tiers.mjs";
import { editedTierFiles, tier1Commands } from "./change-checks.mjs";

const root = path.resolve(import.meta.dirname, "../..");
// runtime.yml's evidence of every tier 0 runtime file after merge (issue 1142).
export const ARTIFACT = "tier0-evidence";

export function readEvidence(directory) {
  const reports = [];
  const unavailable = [];
  let metadata;
  function visit(current) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.name.endsWith(".json")) {
        try {
          const value = JSON.parse(readFileSync(file, "utf8"));
          if (entry.name === "versions.json") metadata = value;
          else if (Array.isArray(value.testResults)) reports.push(value);
          else unavailable.push(`${path.relative(directory, file)} has no runner results`);
        } catch {
          unavailable.push(`${path.relative(directory, file)} is unreadable or incomplete JSON`);
        }
      }
    }
  }
  visit(directory);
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

/** Package wrappers (including the starter tarball) must run on their owning share.
 * PostgreSQL files use the same deal inside the runtime sequencer. */
export async function runTier1(share) {
  const files = tier1Share(share).map((file) => file.name);
  const { tier1, unrun } = editedTierFiles(files);
  if (unrun.length) throw new Error("No tier 1 runner for " + JSON.stringify(unrun));
  let failed = false;
  for (const [, argv] of tier1Commands("tests-toolchain", tier1)) {
    const result = spawnSync(argv[0], argv.slice(1), {
      cwd: root,
      env: { ...process.env, CLOCKGROVE_TEST_TIER: "" },
      stdio: "inherit",
    });
    if (result.status !== 0) failed = true;
  }
  if (
    files.some((file) => file.startsWith("apps/runtime/") && file.endsWith(".postgres.test.ts"))
  ) {
    const result = spawnSync(
      "pnpm",
      [
        "exec",
        "vitest",
        "run",
        "--config",
        "apps/runtime/vitest.runtime.config.ts",
        ...(share ? [`--shard=${share.index}/${share.count}`] : []),
      ],
      {
        cwd: root,
        env: { ...process.env, CLOCKGROVE_RUNTIME_FILES: "postgres", CLOCKGROVE_TEST_TIER: "1" },
        stdio: "inherit",
      },
    );
    if (result.status !== 0) failed = true;
  }
  return Number(failed);
}

/** Every tier 0 runtime file, as a bare `pnpm run test:runtime` runs them, with its evidence. */
export async function runRuntimeTier0() {
  const directory = path.join(root, `.${ARTIFACT}`);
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
