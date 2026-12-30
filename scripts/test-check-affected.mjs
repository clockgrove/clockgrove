// test-tier: 2
// test-seconds: 480
// test-claim: Shared, dependency and leaf defects fail both builder commands.
// test-reason: Six real Turbo runs require an isolated checkout and installation.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const copy = mkdtempSync(path.join(tmpdir(), "affected-"));
const env = { ...process.env, GIT_LFS_SKIP_SMUDGE: "1", TURBO_CACHE: "local:rw", NO_COLOR: "1" };
try {
  execFileSync("git", ["clone", "--quiet", "--shared", ".", copy], { env });
  for (const dir of globSync(["node_modules", "{apps,packages,templates}/*/node_modules"]))
    execFileSync("cp", ["-a", dir, path.join(copy, dir)]);
  // Isolate each edit from the changes that introduced the command itself.
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd: copy });
  for (const [file, reader] of [
    ["infra/media-factory.ts", "@clockgrove/runtime"],
    ["packages/client/src/index.ts", "@clockgrove/game-target"],
    ["packages/create-clockgrove/test/capabilities.journey.test.ts", "create-clockgrove"],
  ]) {
    const target = path.join(copy, file);
    const clean = readFileSync(target, "utf8");
    writeFileSync(target, clean + "\nexport type Probe = MissingCheckAffectedType;\n");
    const results = ["check:affected", "check"].map((command) => {
      const result = spawnSync("pnpm", ["run", command], { cwd: copy, env, encoding: "utf8" });
      const log = result.stdout + result.stderr;
      assert(
        result.status > 0 && log.includes("Cannot find name 'MissingCheckAffectedType'"),
        log.slice(-3000),
      );
      if (command === "check:affected") {
        const selected = log.match(/Package checks: (.+)/u)?.[1].split(", ");
        assert(selected?.includes(reader), log.slice(0, 1000));
        assert(!selected.includes("@clockgrove/contracts"));
      }
      return result.status;
    });
    assert.equal(results[0], results[1]);
    console.log(file, "rejected by both commands");
    writeFileSync(target, clean);
  }
} finally {
  rmSync(copy, { recursive: true, force: true });
}
