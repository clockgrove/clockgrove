import { execFileSync } from "node:child_process";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { digest, validateEvidence } from "../../scripts/ci/evidence.mjs";
import {
  buildWave1Manifest,
  validateWave1Manifest,
} from "../../scripts/ci/qualify-wave1-manifest.mjs";
import {
  buildWave2Manifest,
  validateWave2Manifest,
} from "../../scripts/ci/qualify-wave2-manifest.mjs";
import {
  buildWave3Manifest,
  validateWave3Manifest,
} from "../../scripts/ci/qualify-wave3-manifest.mjs";
import { distributedFixture } from "./helpers/distributed-long-run.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const git = (ref) =>
  execFileSync("git", ["rev-parse", ref], { cwd: root, encoding: "utf8" }).trim();
const execution = { provider: "github-actions", runId: "12345", runAttempt: "2" };
let directory, qualification, retained, options;
beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "clockgrove-distributed-manifests-"));
  qualification = path.join(directory, "qualification");
  retained = path.join(qualification, "distributed-long-run");
  const wave2Directory = path.join(directory, "wave2");
  await mkdir(wave2Directory);
  await distributedFixture(
    retained,
    { commit: git("HEAD"), tree: git("HEAD^{tree}") },
    { ...execution, repository: process.env.GITHUB_REPOSITORY ?? "clockgrove/clockgrove" },
    root,
  );
  await copyFile(
    path.join(retained, "journal-long-runs.json"),
    path.join(wave2Directory, "journal-long-runs.json"),
  );
  options = {
    root,
    execution,
    qualificationDirectory: qualification,
    wave2Directory,
    schema: { hash: digest("fixture"), method: "test fixture", postgres: "18" },
  };
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

it("authenticates the Wave 0 inventory and every Wave 1–3 proof without reporting a monolithic command", async () => {
  execFileSync(process.execPath, ["scripts/ci/evidence.mjs", "generate", qualification], {
    cwd: root,
    env: {
      ...process.env,
      CLOCKGROVE_REQUIRE_DISTRIBUTED_LONG_RUN: "1",
      GITHUB_ACTIONS: "true",
      GITHUB_SHA: git("HEAD"),
      GITHUB_RUN_ID: execution.runId,
      GITHUB_RUN_ATTEMPT: execution.runAttempt,
    },
  });
  const zero = JSON.parse(
    await readFile(path.join(qualification, "evidence-manifest.json"), "utf8"),
  );
  expect(zero.extensions.distributedLongRun.status).toBe("passed");
  expect(zero.commands.some(({ command }) => command.join(" ") === "pnpm run test:long-run")).toBe(
    false,
  );
  const forged = structuredClone(zero);
  forged.artifacts = forged.artifacts.filter(({ path: file }) => !file.endsWith("/parents.json"));
  await expect(validateEvidence(forged, qualification)).rejects.toThrow("inventory mismatch");
  const one = await buildWave1Manifest(options);
  await validateWave1Manifest(one, root, qualification);
  const two = await buildWave2Manifest(options);
  await validateWave2Manifest(two, root, qualification);
  const three = await buildWave3Manifest(options);
  await validateWave3Manifest(three, root, qualification);
  for (const result of [one, two, three]) {
    expect(result.tests.some(({ name }) => name === "test-long-run")).toBe(false);
    expect(result.distributedLongRun).toEqual(zero.extensions.distributedLongRun);
    expect(
      result.exitChecklist.some(({ evidence }) => evidence.includes("distributedLongRun")),
    ).toBe(true);
  }
  expect(two.journal).toMatchObject({
    status: "passed",
    resultDigest: three.distributedLongRun.journalDigest,
  });
  expect(three.scenarios.status).toBe("passed");
  const runs = new Map(three.scenarios.runs.map((row) => [row.run, row]));
  const pure = runs.get("fixture/reference/birth-and-parentage:main");
  expect(pure.oracle).toBe("pure-rules-off");
  expect(pure.finalStateHash).toBe(pure.pureFinalStateHash);
  expect(runs.get("fixture/reference/elder-teaches-young:main").oracle).toBe("authored-golden");
  // The client-branch lane repeats cedar-growth without a golden; the native lane's oracle stands.
  expect(runs.get("fixture/reference/cedar-growth:main").oracle).toBe("authored-golden");
  expect(runs.get("fixture/reference/food-decay-and-conservation:main")).toMatchObject({
    oracle: "public-command-reference",
    boundary: "public-command",
  });
  pure.oracle = "authored-golden";
  await expect(validateWave3Manifest(three, root, qualification)).rejects.toThrow(
    "authenticated lane logs",
  );
});

it("refuses a missing or substituted raw proof, a different Wave 2 copy, or a second command history", async () => {
  const one = await buildWave1Manifest(options);
  await expect(validateWave1Manifest(one, root)).rejects.toThrow("verified raw lanes");
  await expect(
    buildWave1Manifest({ ...options, execution: { ...execution, runAttempt: "3" } }),
  ).rejects.toThrow("runAttempt");
  const other = path.join(directory, "other");
  await mkdir(other);
  const copy = path.join(other, "journal-long-runs.json");
  await copyFile(path.join(retained, "journal-long-runs.json"), copy);
  await appendFile(copy, "\n");
  await expect(buildWave2Manifest({ ...options, wave2Directory: other })).rejects.toThrow(
    "Wave 2 journal copy differs from the authenticated journal",
  );
  await writeFile(path.join(qualification, "test-long-run.log"), "other independent invocation");
  try {
    await expect(buildWave1Manifest(options)).rejects.toThrow("mixed long-run evidence formats");
  } finally {
    await rm(path.join(qualification, "test-long-run.log"));
  }
});
