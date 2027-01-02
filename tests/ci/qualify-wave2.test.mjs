// The Wave 2 evidence manifest claims no more than its receipts show: receipts and journal results
// pass only the items they prove, review items stay `review`, deferred items name their issue, and a
// journal result that disagrees with a golden or an upgraded disposition is refused.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { digest } from "../../scripts/ci/evidence.mjs";
import { hostedRecord, writeHostedEvidence } from "../../scripts/ci/hosted-qualification.mjs";
import {
  buildWave2Manifest,
  exitChecklist,
  JOURNAL_LONG_RUNS,
  JOURNAL_RESULT,
  RECEIPTS,
  REQUIRED_CHECKS,
  validateWave2Manifest,
} from "../../scripts/ci/qualify-wave2-manifest.mjs";
import { deployableWorldPackDirectories } from "../../scripts/ci/world-packs.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
let directory;

beforeAll(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "clockgrove-wave2-manifest-test-"));
  for (const [name, command] of RECEIPTS) {
    const log = `${name} ok\n`;
    await writeFile(path.join(directory, `${name}.log`), log);
    await writeFile(
      path.join(directory, `${name}.result.json`),
      JSON.stringify({
        commit: git("rev-parse", "HEAD"),
        tree: git("rev-parse", "HEAD^{tree}"),
        usage: null,
        command,
        exitCode: 0,
        status: "passed",
        signal: null,
        errorCode: null,
        startedAt: "2026-10-19T00:00:00.000Z",
        completedAt: "2026-10-19T00:00:01.000Z",
        outputDigest: digest(log),
      }),
    );
  }
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

const build = (hostedDirectory) =>
  buildWave2Manifest({
    root,
    qualificationDirectory: directory,
    wave2Directory: directory,
    hostedDirectory,
    execution: { provider: "local", runId: null, runAttempt: null },
    schema: { hash: digest("schema"), method: "test", postgres: "18.6" },
  });

/** A passing journal result: every committed pack's golden runs and every declared long run. */
async function writeJournal(edit = (runs) => runs) {
  const run = (set, pack, scenario, name, finalStateHash) => ({
    set,
    pack,
    scenario,
    run: name,
    reference: set === "scenarios" ? "golden" : "pure",
    passed: true,
    checks: REQUIRED_CHECKS.map((id) => ({ id, passed: true })),
    kernelCalls: 4,
    events: 10,
    snapshots: 3,
    suffixEvents: 2,
    kernelMs: 5,
    journalMs: 20,
    finalStateHash,
    journalLatencyMs: { calls: 4, p50: 4, p95: 6, max: 6, mean: 5 },
    replay: { events: 12, ms: 3 },
  });
  const runs = [];
  for (const pack of await deployableWorldPackDirectories(root))
    for (const name of await readdir(path.join(root, "worlds", pack, "goldens"))) {
      const golden = JSON.parse(
        await readFile(path.join(root, "worlds", pack, "goldens", name), "utf8"),
      );
      for (const entry of golden.runs)
        runs.push(run("scenarios", pack, name.slice(0, -5), entry.name, entry.finalStateHash));
    }
  for (const name of JOURNAL_LONG_RUNS) {
    const index = name.lastIndexOf("/");
    const pack = name.slice(0, index);
    const scenario = name.slice(index + 1);
    for (const plan of ["main", "aggregate"])
      runs.push(run("long-runs", pack, scenario, plan, digest(name)));
  }
  await writeFile(
    path.join(directory, JOURNAL_RESULT),
    JSON.stringify({
      kind: "clockgrove.wave2-journal-long-runs",
      version: 1,
      candidate: { commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}") },
      host: { cpus: 4 },
      runs: edit(runs),
    }),
  );
}

const dispositions = (manifest) => manifest.exitChecklist.map((entry) => entry.disposition);

it("passes only what receipts and journal results show and refuses an upgrade", async () => {
  const receiptsOnly = await validateWave2Manifest(await build(), root);
  // Items 2 and 11 lost their prior-release evidence to issue 584; items 4, 9 and 12 need the journal
  // results; item 14 needs the bootstrap record.
  expect(dispositions(receiptsOnly)).toEqual([
    "review",
    "deferred",
    "passed",
    "pending",
    "review",
    "review",
    "review",
    "review",
    "pending",
    "review",
    "deferred",
    "pending",
    "review",
    "pending",
  ]);
  expect(receiptsOnly.exitDecision.status).toBe("not-qualified");
  expect(receiptsOnly.exitChecklist[13].deferred[0].issues).toEqual([2]);

  await writeJournal();
  const withJournal = await validateWave2Manifest(await build(), root);
  expect(withJournal.journal.status).toBe("passed");
  expect([3, 8, 11].map((index) => withJournal.exitChecklist[index].disposition)).toEqual([
    "passed",
    "passed",
    "passed",
  ]);
  expect(withJournal.journal.performance[0].replay.eventsPerSecond).toBe(4000);

  const upgraded = structuredClone(withJournal);
  Object.assign(upgraded.exitChecklist[4], { disposition: "passed", observed: "x" });
  await expect(validateWave2Manifest(upgraded, root)).rejects.toThrow("dispositions exceed");
  const decided = structuredClone(withJournal);
  decided.exitDecision.status = "qualified";
  await expect(validateWave2Manifest(decided, root)).rejects.toThrow("exit decision");
});

it("refuses a journal run whose final hash is not its golden's, and an incomplete set", async () => {
  await writeJournal((runs) => [{ ...runs[0], finalStateHash: digest("other") }, ...runs.slice(1)]);
  await expect(build()).rejects.toThrow("golden mismatch");
  await writeJournal((runs) => runs.slice(1));
  expect((await build()).journal.status).toBe("incomplete");

  await writeJournal((runs) => {
    const year = runs.find((run) => run.scenario === "long-run-one-year");
    year.checks[0].passed = false;
    return runs;
  });
  expect((await build()).journal.status).toBe("failed");
  await writeJournal((runs) => runs.filter((run) => run.scenario !== "long-run-one-year"));
  expect((await build()).journal.status).toBe("incomplete");
});

it("defers RW-0209's prior-release items to issue 584, never passes them, and digests db/schema", async () => {
  const manifest = await validateWave2Manifest(await build(), root);
  expect(manifest.database.baseline.map((file) => file.path)).toEqual(
    (await readdir(path.join(root, "db/schema")))
      .filter((name) => name.endsWith(".sql"))
      .sort()
      .map((name) => `db/schema/${name}`),
  );
  expect([1, 10].map((index) => manifest.exitChecklist[index].disposition)).toEqual([
    "deferred",
    "deferred",
  ]);
  expect(manifest.exitChecklist[1].deferred.map((part) => part.issues)).toEqual([[584]]);
  expect(manifest.exitChecklist[10].deferred.map((part) => part.issues)).toEqual([[584], [677]]);

  const upgraded = structuredClone(manifest);
  upgraded.exitChecklist[1].disposition = "passed";
  await expect(validateWave2Manifest(upgraded, root)).rejects.toThrow("dispositions exceed");

  const failedReceipt = structuredClone(manifest);
  failedReceipt.tests.find((item) => item.name === "db-verify").status = "failed";
  await expect(validateWave2Manifest(failedReceipt, root)).rejects.toThrow("dispositions exceed");
  const items = manifest.exitChecklist.map((entry) => entry.item);
  expect(exitChecklist(failedReceipt, items)[1].disposition).toBe("failed");
});

it("binds a passed R2 staging entry to the hosted artifact and its deploy", async () => {
  expect((await build()).r2Staging).toEqual({ disposition: "pending" });
  const hosted = path.join(directory, "hosted");
  await mkdir(path.join(hosted, "out"), { recursive: true });
  const file = path.join(hosted, "out", "wave2.json");
  await writeFile(file, JSON.stringify({ r2: "passed" }));
  const candidate = git("rev-parse", "HEAD");
  const record = hostedRecord({
    command: "qualify:wave2:staging",
    candidate,
    deploy: { runId: "83", commit: candidate },
    qualification: { runId: "91" },
  });
  const written = await writeHostedEvidence(hosted, record);
  const manifest = await validateWave2Manifest(await build(hosted), root, directory, hosted);
  expect(manifest.r2Staging).toEqual({
    disposition: "passed",
    citation: { command: "qualify:wave2:staging", run: "91", digest: written },
    deploy: { runId: "83", commit: candidate },
  });
  await expect(validateWave2Manifest(manifest, root, directory)).rejects.toThrow("R2 staging");
  await writeFile(file, JSON.stringify({ r2: "hosted only" }));
  await expect(validateWave2Manifest(manifest, root, directory, hosted)).rejects.toThrow(
    "hosted evidence files differ",
  );
  const local = path.join(directory, "local");
  await mkdir(path.join(local, "out"), { recursive: true });
  await writeFile(path.join(local, "out", "wave2.json"), JSON.stringify({ r2: "hosted only" }));
  await writeHostedEvidence(local, record);
  await expect(build(local)).rejects.toThrow("R2 staging round-trip did not pass");
});
