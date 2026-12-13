// Affected-only tier 0 (docs/runbooks/testing.md, "Test tiers", issues 726 and 1141): a change no
// package test reads (a workflow, a wave plan, an agent skill, a document) runs none of the uncached
// suites, and a runtime source change runs the runtime and database suites but not replay. Each
// change is a real commit on HEAD, written to the object store through a scratch index (no ref,
// working tree or index of the checkout changes), and Turborepo decides what it affects. Turborepo
// also counts the checkout's uncommitted changes, so each result is read against HEAD's own, which
// is empty in CI's clean checkout.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { affectedPackages, affectedSuites, changedFiles } from "../../scripts/ci/affected.mjs";

const root = path.resolve(import.meta.dirname, "../..");

async function commitChanging(file, content = `changed by ${file}\n`) {
  const scratch = await mkdtemp(path.join(tmpdir(), "affected-"));
  const env = {
    ...process.env,
    GIT_INDEX_FILE: path.join(scratch, "index"),
    GIT_AUTHOR_NAME: "affected test",
    GIT_AUTHOR_EMAIL: "affected@test.invalid",
    GIT_COMMITTER_NAME: "affected test",
    GIT_COMMITTER_EMAIL: "affected@test.invalid",
  };
  const git = (args, input) =>
    execFileSync("git", args, { cwd: root, env, input, encoding: "utf8" }).trim();
  try {
    git(["read-tree", "HEAD"]);
    const blob = git(["hash-object", "-w", "--stdin"], content);
    git(["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`]);
    return git(["commit-tree", git(["write-tree"]), "-p", "HEAD", "-m", `change ${file}`]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// The suites a commit on HEAD runs: the packages it affects beyond the checkout's own, and its files.
function suites(commit) {
  const own = new Set(affectedPackages("HEAD", "HEAD"));
  const packages = affectedPackages("HEAD", commit).filter((name) => !own.has(name));
  return affectedSuites(packages, changedFiles("HEAD", commit));
}
const none = { runtime: false, database: false, replay: false };
const every = { runtime: true, database: true, replay: true };

it("runs no uncached suite for a workflow, wave plan, agent skill or document change", async () => {
  for (const file of [
    ".github/workflows/pendulum.yml",
    "docs/waves/affected-probe.md",
    ".agents/skills/affected-probe/SKILL.md",
    "docs/affected-probe.md",
  ])
    expect([file, suites(await commitChanging(file))]).toEqual([file, none]);
});

it("runs the runtime suite for a runtime source, shared schema, lockfile or root script change", async () => {
  const runtime = await commitChanging("apps/runtime/src/affected-probe.ts");
  expect(suites(runtime)).toEqual({ runtime: true, database: true, replay: false });
  for (const file of ["schemas/affected-probe.json", "pnpm-lock.yaml", "scripts/database/lib.mjs"])
    expect([file, suites(await commitChanging(file))]).toEqual([file, every]);
});

it("runs every uncached suite when the root package.json, which defines their commands, changes", async () => {
  const manifest = JSON.parse(
    execFileSync("git", ["show", "HEAD:package.json"], { cwd: root, encoding: "utf8" }),
  );
  manifest.scripts["affected-probe"] = "true";
  const change = await commitChanging("package.json", `${JSON.stringify(manifest, null, 2)}\n`);
  expect(suites(change)).toEqual(every);
});
