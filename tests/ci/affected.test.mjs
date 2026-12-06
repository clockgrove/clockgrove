// Affected-only tier 0 (docs/runbooks/testing.md, "Test tiers"): a docs-only change runs none of the
// uncached suites, the database ones included, and a runtime source change runs the runtime and
// database suites but not replay. Each change is a real commit on HEAD, written to the object store
// through a scratch index (no ref, working tree or index of the checkout changes), and Turborepo
// decides what it affects.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { affectedPackages, affectedSuites } from "../../scripts/ci/affected.mjs";

const root = path.resolve(import.meta.dirname, "../..");

async function commitChanging(file) {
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
    const blob = git(["hash-object", "-w", "--stdin"], `changed by ${file}\n`);
    git(["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`]);
    return git(["commit-tree", git(["write-tree"]), "-p", "HEAD", "-m", `change ${file}`]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

it("runs no uncached suite for a docs-only change and the runtime's for a runtime change", async () => {
  const docs = await commitChanging("docs/runbooks/testing.md");
  expect(affectedPackages("HEAD", docs)).toEqual([]);
  expect(affectedSuites(affectedPackages("HEAD", docs))).toEqual({
    runtime: false,
    database: false,
    replay: false,
  });
  const runtime = await commitChanging("apps/runtime/src/affected-probe.ts");
  expect(affectedPackages("HEAD", runtime)).toEqual(["@clockgrove/runtime"]);
  expect(affectedSuites(["@clockgrove/runtime"])).toEqual({
    runtime: true,
    database: true,
    replay: false,
  });
});
