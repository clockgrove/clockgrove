// Nightly Qualification runs the full runtime suite in shards, without Quality's tier or change filters.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrap, canonicalCommands } from "../bootstrap.mjs";
import { runtimeCommand } from "./change-checks.mjs";
import { digest, readPassingReceipt, recordCommand, root } from "./evidence.mjs";

const [name, command] = runtimeCommand();
/** The nightly runs every tier, so it needs more shares than Quality's tier 0 files do. */
const NIGHTLY_SHARES = 6;

export function nightlyShares() {
  return Array.from({ length: NIGHTLY_SHARES }, (_, index) => {
    const [, argv] = runtimeCommand(undefined, [`--shard=${index + 1}/${NIGHTLY_SHARES}`]);
    return [`runtime-${index + 1}`, argv];
  });
}

export async function collectRuntime(inputs, directory) {
  const git = (ref) =>
    execFileSync("git", ["rev-parse", ref], { cwd: root, encoding: "utf8" }).trim();
  const candidate = { commit: git("HEAD"), tree: git("HEAD^{tree}") };
  if (process.env.GITHUB_SHA) assert.equal(candidate.commit, process.env.GITHUB_SHA);
  const receipts = [];
  const logs = [];
  for (const [share, argv] of nightlyShares()) {
    const receipt = await readPassingReceipt(inputs, share, candidate, argv);
    receipts.push(receipt);
    logs.push(JSON.stringify(receipt), await readFile(path.join(inputs, share + ".log"), "utf8"));
  }

  // Wave 0 and the manifest read one canonical receipt. Its log binds every original receipt
  // and transcript, in share order, regardless of the order in which the runners finished.
  const output = logs.join("\n");
  const result = {
    ...candidate,
    command,
    usage: null,
    exitCode: 0,
    status: "passed",
    signal: null,
    errorCode: null,
    startedAt: receipts
      .map((r) => r.startedAt)
      .sort()
      .at(0),
    completedAt: receipts
      .map((r) => r.completedAt)
      .sort()
      .at(-1),
    outputDigest: digest(output),
  };
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, name + ".log"), output, { flag: "wx" });
  await writeFile(path.join(directory, name + ".result.json"), JSON.stringify(result), {
    flag: "wx",
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, directory, share] = process.argv.slice(2);
  if (mode === "bootstrap") {
    await collectRuntime(directory, process.env.CI_EVIDENCE_DIR);
    const remaining = canonicalCommands.map(([label]) => label).filter((label) => label !== name);
    process.exitCode = await bootstrap(process.env.CI_EVIDENCE_DIR, remaining);
  } else {
    assert.equal(mode, "run");
    const argv = new Map(nightlyShares()).get(share);
    assert(argv, "unknown runtime share");
    delete process.env.CLOCKGROVE_TEST_TIER;
    delete process.env.CLOCKGROVE_RUNTIME_FILES;
    process.exitCode = await recordCommand(directory, share, argv);
  }
}
