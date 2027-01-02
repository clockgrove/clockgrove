// test-tier: 0
// test-seconds: 0.5
// test-claim: Regenerating goldens replays none when a branch changes no replay input from main, also while it is merging main
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { changedReplayInputs } from "../../scripts/lib/golden-proofs.mjs";

it("names only the replay inputs the branch itself changed", () => {
  const root = mkdtempSync(join(tmpdir(), "clockgrove-golden-inputs-"));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
      cwd: root,
      stdio: "pipe",
    });
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const commit = (path, text) => {
    write(path, text);
    git("add", ".");
    git("commit", "-qm", path);
  };
  const inputs = () => changedReplayInputs(root, ["src/engine.ts"], "main");
  try {
    git("init", "-qb", "main");
    commit("src/engine.ts", "one");
    git("switch", "-qc", "branch");
    commit("docs/page.md", "words");
    expect(inputs()).toEqual([]);

    // Main's own engine change is no change of the branch, even before the merge is committed.
    git("switch", "-q", "main");
    commit("src/engine.ts", "two");
    git("switch", "-q", "branch");
    git("merge", "-q", "--no-commit", "--no-ff", "main");
    expect(inputs()).toEqual([]);

    write("src/engine.ts", "three");
    write("worlds/hall/manifest.json", "{}");
    write("worlds/hall/resources/letter.md", "dear");
    write("worlds/hall/README.md", "not in the pack");
    write("src/other.ts", "not bundled");
    expect(inputs()).toEqual([
      "src/engine.ts",
      "worlds/hall/manifest.json",
      "worlds/hall/resources/letter.md",
    ]);
    expect(changedReplayInputs(root, ["src/engine.ts"], "no-such-branch")).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
