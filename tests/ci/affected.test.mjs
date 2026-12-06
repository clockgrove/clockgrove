// Affected-only tier 0 (docs/runbooks/testing.md, "Test tiers"): a docs-only change runs none of the
// uncached suites, the database ones included, and a runtime source change runs the runtime and
// database suites but not replay. Each change is a real commit on HEAD, written to the object store
// through a scratch index (no ref, working tree or index of the checkout changes), and Turborepo
// decides what it affects. Turborepo also counts the checkout's uncommitted changes, so each result
// is read against HEAD's own, which is empty in CI's clean checkout.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { affectedPackages, affectedSuites } from "../../scripts/ci/affected.mjs";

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

it("runs no uncached suite for a docs-only change and the runtime's for a runtime change", async () => {
  const uncommitted = affectedPackages("HEAD", "HEAD");
  // A new document no code reads; joined, so no literal here names a document.
  const docs = await commitChanging(path.join("docs", "affected-probe.md"));
  expect(affectedPackages("HEAD", docs)).toEqual(uncommitted);
  expect(affectedSuites([])).toEqual({ runtime: false, database: false, replay: false });
  const runtime = await commitChanging("apps/runtime/src/affected-probe.ts");
  expect(affectedPackages("HEAD", runtime)).toEqual(
    [...new Set([...uncommitted, "@clockgrove/runtime"])].sort(),
  );
  expect(affectedSuites(["@clockgrove/runtime"])).toEqual({
    runtime: true,
    database: true,
    replay: false,
  });
});

it("runs every uncached suite when the root package.json, which defines their commands, changes", async () => {
  const manifest = JSON.parse(
    execFileSync("git", ["show", "HEAD:package.json"], { cwd: root, encoding: "utf8" }),
  );
  manifest.scripts["affected-probe"] = "true";
  const change = await commitChanging("package.json", `${JSON.stringify(manifest, null, 2)}\n`);
  expect(affectedSuites(affectedPackages("HEAD", change))).toEqual({
    runtime: true,
    database: true,
    replay: true,
  });
});
