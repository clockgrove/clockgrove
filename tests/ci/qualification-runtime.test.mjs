// test-tier: 0
// test-seconds: 3
// test-claim: Nightly runtime shares partition the full suite and only complete candidate receipts qualify.
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { collectEvidence, digest, readPassingReceipt, root } from "../../scripts/ci/evidence.mjs";
import { collectRuntime, nightlyShares } from "../../scripts/ci/qualification-runtime.mjs";

const command = ["pnpm", "run", "test:runtime"];

it("partitions the whole nightly runtime suite exactly once", async () => {
  const env = { ...process.env };
  delete env.CLOCKGROVE_TEST_TIER;
  delete env.CLOCKGROVE_RUNTIME_FILES;
  const files = (...args) => {
    const stdout = execFileSync(
      process.execPath,
      [
        "node_modules/vitest/vitest.mjs",
        "list",
        "--filesOnly",
        "--json",
        "--config",
        "apps/runtime/vitest.runtime.config.ts",
        ...args,
      ],
      { cwd: root, env, encoding: "utf8" },
    );
    return JSON.parse(stdout.slice(stdout.indexOf("["))).map(({ file }) => file);
  };
  const shares = nightlyShares();
  const workflow = await readFile(path.join(root, ".github/workflows/qualification.yml"), "utf8");
  expect(workflow).toContain(`share: [${shares.map(([name]) => `"${name}"`).join(", ")}]`);
  const actual = shares.flatMap(([, argv]) => {
    expect(argv.slice(0, 3)).toEqual(command);
    const list = files(...argv.slice(3));
    expect(list.length).toBeGreaterThan(0);
    return list;
  });
  expect(new Set(actual).size).toBe(actual.length);
  expect(actual.sort()).toEqual(files().sort());
});

it("collects one runtime receipt and refuses missing, failed or foreign shares", async () => {
  const git = (ref) =>
    execFileSync("git", ["rev-parse", ref], { cwd: root, encoding: "utf8" }).trim();
  const candidate = { commit: git("HEAD"), tree: git("HEAD^{tree}") };
  const inputs = await mkdtemp(path.join(os.tmpdir(), "nightly-runtime-"));
  const output = path.join(inputs, "collected");
  const put = async (index, changes = {}) => {
    const label = `runtime-${index}`;
    const log = "transcript " + index;
    await writeFile(path.join(inputs, label + ".log"), log);
    await writeFile(
      path.join(inputs, label + ".result.json"),
      JSON.stringify({
        ...candidate,
        command: [...command, "--shard=" + index + "/6"],
        exitCode: 0,
        status: "passed",
        signal: null,
        errorCode: null,
        startedAt: `2026-12-26T00:0${index}:00.000Z`,
        completedAt: `2026-12-26T00:1${index}:00.000Z`,
        outputDigest: digest(log),
        ...changes,
      }),
    );
  };
  try {
    await put(1);
    for (const index of [3, 4, 5, 6]) await put(index);
    await expect(collectRuntime(inputs, output)).rejects.toThrow(/ENOENT/);
    await put(2, { status: "failed", exitCode: 1 });
    await expect(collectRuntime(inputs, output)).rejects.toThrow(/exit zero/);
    await put(2, { commit: "a".repeat(40) });
    await expect(collectRuntime(inputs, output)).rejects.toThrow(/candidate mismatch/);
    await put(2, { command: [...command, "--shard=1/6"] });
    await expect(collectRuntime(inputs, output)).rejects.toThrow(/command mismatch/);
    await put(2);
    await collectRuntime(inputs, output);
    expect((await readdir(output)).sort()).toEqual([
      "test-runtime.log",
      "test-runtime.result.json",
    ]);
    const receipt = await readPassingReceipt(output, "test-runtime", candidate, command);
    const manifest = await collectEvidence(output, {
      provider: "local",
      runId: null,
      runAttempt: null,
    });
    expect(manifest.tests).toEqual([receipt]);
    expect(manifest.extensions.missingCommands).not.toContain("test:runtime");
    expect(receipt.startedAt).toBe("2026-12-26T00:01:00.000Z");
    expect(receipt.completedAt).toBe("2026-12-26T00:16:00.000Z");
    const log = await readFile(path.join(output, "test-runtime.log"), "utf8");
    for (const i of [1, 2, 3, 4, 5, 6]) expect(log).toContain("transcript " + i);
  } finally {
    await rm(inputs, { recursive: true, force: true });
  }
});
