// A protected Qualification can supply one original command receipt or independently observed
// runner receipts. Read the latter from the same retained directory that release tooling receives.
import assert from "node:assert/strict";
import { lstat } from "node:fs/promises";
import path from "node:path";

export const DISTRIBUTED_DIRECTORY = "distributed-long-run";

async function statIfPresent(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  }
}

export async function distributedProof(directory, candidate, execution, source) {
  if (!directory) return undefined;
  const location = path.join(directory, DISTRIBUTED_DIRECTORY);
  const stat = await statIfPresent(location);
  if (!stat) return undefined;
  assert(stat.isDirectory(), "distributed evidence must be a real directory");
  for (const file of ["test-long-run.result.json", "test-long-run.log"])
    assert(!(await statIfPresent(path.join(directory, file))), "mixed long-run evidence formats");
  const { readDistributedLongRun } = await import("./distributed-long-run.mjs");
  const repository =
    process.env.GITHUB_ACTIONS === "true" ? process.env.GITHUB_REPOSITORY : undefined;
  if (repository && execution.repository)
    assert.equal(execution.repository, repository, "qualification repository mismatch");
  const expected = repository ? { ...execution, repository } : execution;
  return readDistributedLongRun(location, candidate, expected, { root: source });
}

export async function validateDistributedProof(recorded, directory, candidate, execution, source) {
  const verified = await distributedProof(directory, candidate, execution, source);
  assert.deepEqual(
    recorded,
    verified,
    "distributed long-run evidence requires its verified raw lanes",
  );
  return verified;
}

export const qualificationReceiptList = (receipts, proof) =>
  proof ? receipts.filter(([name]) => name !== "test-long-run") : receipts;

export function qualificationStatus(manifest, name) {
  if (name === "test-long-run" && manifest.distributedLongRun)
    return manifest.distributedLongRun.status;
  return manifest.tests.find((item) => item.name === name)?.status ?? "missing";
}

export const qualificationEvidence = (manifest, names) =>
  names.map((name) =>
    name === "test-long-run" && manifest.distributedLongRun
      ? "distributedLongRun"
      : `tests:${name}`,
  );
