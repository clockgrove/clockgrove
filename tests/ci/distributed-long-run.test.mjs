// Retained transfer evidence must substantiate each observed task and the single hosted deadline.
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { readDistributedLongRun } from "../../scripts/ci/distributed-long-run.mjs";
import { coveragePlan } from "../../scripts/ci/distributed-long-run-plan.mjs";
import {
  hashesAt,
  laneFiles,
  validateJournal,
  validateTranscript,
  verifyLane,
} from "../../scripts/ci/distributed-long-run-proof.mjs";
import { root } from "../../scripts/ci/evidence.mjs";
import { distributedFixture } from "./helpers/distributed-long-run.mjs";

it("rebuilds a distributed result from the six observed lanes and rejects incomplete or inconsistent evidence", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "clockgrove-proof-test-"));
  const git = (ref) =>
    execFileSync("git", ["rev-parse", ref], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    }).trim();
  const candidate = { commit: git("HEAD"), tree: git("HEAD^{tree}") };
  const execution = {
    provider: "github-actions",
    runId: "123",
    runAttempt: "1",
    repository: "example/clockgrove",
  };
  try {
    const result = await distributedFixture(directory, candidate, execution, root);
    expect(await readDistributedLongRun(directory, candidate, execution)).toEqual(result);
    await expect(
      readDistributedLongRun(directory, candidate, { ...execution, runAttempt: "2" }),
    ).rejects.toThrow(/runAttempt/);
    const plan = await coveragePlan(root);
    const id = "autonomous-reference",
      dir = path.join(directory, "lanes", id);
    const logFile = path.join(dir, "command.log"),
      log = await readFile(logFile, "utf8");
    const first = log.split("\n")[0];
    // An initdb progress prompt and an independent evidence write share one physical line.
    const prompt = "running bootstrap script ... ";
    const framed = log.replace(first, prompt + first);
    expect(validateTranscript(framed, plan[id])).toEqual(validateTranscript(log, plan[id]));
    expect(() => validateTranscript(framed.replace(prompt, "unrelated ... "), plan[id])).toThrow(
      /coverage/,
    );
    expect(() => validateTranscript(framed.replace(first, first + " trailing"), plan[id])).toThrow(
      /coverage/,
    );
    expect(() => validateTranscript(`${framed}\n${first}`, plan[id])).toThrow(/coverage/);
    expect(() => validateTranscript(log.replace(first, ""), plan[id])).toThrow(/coverage/);
    expect(() => validateTranscript(`${log}\n${first}`, plan[id])).toThrow(/coverage/);
    const journal = JSON.parse(
      await readFile(path.join(directory, "journal-long-runs.json"), "utf8"),
    );
    journal.runs[0].checks.pop();
    expect(() => validateJournal(journal, candidate, plan.journal.journal)).toThrow(/checks/);
    await writeFile(logFile, `${log}\n`);
    await expect(readDistributedLongRun(directory, candidate, execution)).rejects.toThrow(/digest/);
    await writeFile(logFile, log);
    const laneFile = path.join(dir, "lane.json");
    const original = JSON.parse(await readFile(laneFile, "utf8"));
    const receiptFile = path.join(dir, "command.result.json");
    const receipt = JSON.parse(await readFile(receiptFile, "utf8"));
    for (const [delta, reason] of [
      [{ exitCode: 1 }, /exit zero/],
      [{ completedAt: new Date(Date.parse(result.startedAt) + 1800001).toISOString() }, /deadline/],
      [{ startedAt: new Date(Date.parse(result.startedAt) - 1).toISOString() }, /deadline/],
    ]) {
      await writeFile(receiptFile, JSON.stringify({ ...receipt, ...delta }));
      await writeFile(
        laneFile,
        JSON.stringify({ ...original, artifacts: await hashesAt(dir, laneFiles(id)) }),
      );
      await expect(
        verifyLane({ dir, id, candidate, execution, startedAt: result.startedAt, plan }),
      ).rejects.toThrow(reason);
    }
    await symlink(logFile, path.join(directory, "unexpected-link"));
    await expect(readDistributedLongRun(directory, candidate, execution)).rejects.toThrow(
      /artifact path/,
    );
    await rm(path.join(directory, "unexpected-link"));
    await rm(path.join(directory, "lanes/portable"), { recursive: true });
    await expect(readDistributedLongRun(directory, candidate, execution)).rejects.toThrow(
      /unexpected distributed/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
