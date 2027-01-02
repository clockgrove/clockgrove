// test-tier: 0
// test-seconds: 1.5
// test-claim: A test describes its own tier in a header that every tier reader reads, and two
//   branches that each add a test to one package merge without a conflict
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { tierListProblems } from "../../scripts/check-test-file-limit.mjs";
import {
  allTierEntries,
  outsideTier,
  readTierHeader,
  readTierList,
  tierEntry,
} from "../../scripts/test-tiers.mjs";

const header = (tier, claim, reason) =>
  `// test-tier: ${tier}\n// test-seconds: 2.5\n// test-claim: ${claim}\n${reason ? `// test-reason: ${reason}\n` : ""}import { it } from "vitest";\n`;

async function inTemporary(run) {
  const directory = await mkdtemp(path.join(tmpdir(), "clockgrove-tier-headers-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function write(directory, file, text) {
  await mkdir(path.dirname(path.join(directory, file)), { recursive: true });
  await writeFile(path.join(directory, file), text);
}

it("reads a test's own header wherever a tier list is read", () =>
  inTemporary(async (directory) => {
    const list = { "test/listed.test.ts": { tier: 0, seconds: 1, claim: "Keeps the list" } };
    await write(directory, "test-tiers.json", JSON.stringify(list));
    await write(directory, "test/listed.test.ts", "");
    await write(
      directory,
      "test/own.test.ts",
      "#!/usr/bin/env node\n// test-tier: 2\n// test-seconds: 4.5\n// test-claim: Keeps a wrapped\n//   claim whole\n// test-reason: Runs a real server\n// An ordinary comment.\nimport { it } from 'vitest';\n// test-tier: 0\n",
    );
    const own = path.join(directory, "test/own.test.ts");
    const entry = {
      tier: 2,
      seconds: 4.5,
      claim: "Keeps a wrapped claim whole",
      reason: "Runs a real server",
    };
    expect(readTierHeader(own)).toEqual({ entry, problems: [] });
    expect(tierEntry(own)).toEqual(entry);
    expect(readTierList(directory)).toEqual({ ...list, "test/own.test.ts": entry });
    expect(
      allTierEntries([directory])
        .map(([file]) => path.basename(file))
        .sort(),
    ).toEqual(["listed.test.ts", "own.test.ts"]);
    const tier = (value) =>
      outsideTier(directory, [directory], {
        argv: [],
        environment: { CLOCKGROVE_TEST_TIER: value },
      });
    expect(tier("0")).toEqual(["test/own.test.ts"]);
    expect(tier("2")).toEqual(["test/listed.test.ts"]);
  }));

it("refuses a header without a tier, claim or needed reason, and a test described twice", () =>
  inTemporary(async (directory) => {
    await write(directory, "a/bare.test.ts", "// test-seconds: 1\n// test-seconds: 2\n");
    await write(directory, "a/slow.test.ts", header(1, "Keeps slow work"));
    await write(directory, "a/twice.test.ts", header(0, "Keeps twice"));
    const files = ["a/bare.test.ts", "a/slow.test.ts", "a/twice.test.ts"];
    const headed = files.map((file) => {
      const { entry, problems } = readTierHeader(path.join(directory, file));
      return [file, entry, problems];
    });
    const listed = [["a/twice.test.ts", { tier: 0, seconds: 1, claim: "Keeps twice" }]];
    expect(tierListProblems(files, listed, headed)).toEqual([
      "a/bare.test.ts: its header gives test-seconds twice",
      "a/twice.test.ts: described both in its header and in its package's test-tiers.json; keep one",
      "a/bare.test.ts: no tier",
      "a/bare.test.ts: no claim",
      "a/slow.test.ts: tier 1 needs a reason",
    ]);
  }));

it("merges two branches that each add a test to one package, one after the other", () =>
  inTemporary(async (directory) => {
    const git = (...args) =>
      spawnSync("git", ["-c", "user.name=Tier", "-c", "user.email=tier@example.invalid", ...args], {
        cwd: directory,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
    const commit = async (files, message) => {
      for (const [file, text] of Object.entries(files)) await write(directory, file, text);
      expect(git("add", "-A").status).toBe(0);
      expect(git("commit", "-qm", message).status).toBe(0);
    };
    const list = (...files) =>
      `${JSON.stringify(Object.fromEntries(files.map((file) => [`test/${file}`, { tier: 0, seconds: 1, claim: `Keeps ${file}` }])), null, 2)}\n`;
    expect(git("init", "-q", "-b", "main").status).toBe(0);
    await commit(
      { "pkg/test-tiers.json": list("old.test.ts"), "pkg/test/old.test.ts": "" },
      "base",
    );
    // Each branch adds a test, first by its own header and then, as before, to the list.
    const branches = { a: "a.test.ts", b: "b.test.ts" };
    for (const [name, file] of Object.entries(branches)) {
      expect(git("checkout", "-qb", name, "main").status).toBe(0);
      await commit({ [`pkg/test/${file}`]: header(0, `Keeps ${name}`) }, `add ${file}`);
      expect(git("checkout", "-qb", `${name}-listed`, "main").status).toBe(0);
      await commit(
        { "pkg/test-tiers.json": list("old.test.ts", file), [`pkg/test/${file}`]: "" },
        `list ${file}`,
      );
    }
    expect(git("checkout", "-q", "main").status).toBe(0);
    for (const name of Object.keys(branches)) {
      const merge = git("merge", "--no-ff", "-qm", `merge ${name}`, name);
      expect(merge.status, merge.stdout + merge.stderr).toBe(0);
    }
    expect(Object.keys(readTierList(path.join(directory, "pkg"))).sort()).toEqual([
      "test/a.test.ts",
      "test/b.test.ts",
      "test/old.test.ts",
    ]);
    // The same two tests added to the shared list clash on the second merge.
    expect(git("checkout", "-qb", "listed", "main~2").status).toBe(0);
    expect(git("merge", "--no-ff", "-qm", "merge a", "a-listed").status).toBe(0);
    const clash = git("merge", "--no-ff", "-qm", "merge b", "b-listed");
    expect(clash.status).not.toBe(0);
    expect(clash.stdout).toContain("CONFLICT (content): Merge conflict in pkg/test-tiers.json");
  }));
