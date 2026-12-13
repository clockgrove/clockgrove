// Retained transfer evidence must substantiate each observed task and the single hosted deadline.
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { readDistributedLongRun } from "../../scripts/ci/distributed-long-run.mjs";
import { coveragePlan, laneCommand, parents } from "../../scripts/ci/distributed-long-run-plan.mjs";
import {
  hashesAt,
  laneFiles,
  validateJournal,
  validateTranscript,
  verifyLane,
} from "../../scripts/ci/distributed-long-run-proof.mjs";
import { root } from "../../scripts/ci/evidence.mjs";
import { distributedFixture } from "./helpers/distributed-long-run.mjs";

it("rebuilds a distributed result from the observed lanes and rejects incomplete or inconsistent evidence", async () => {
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
    const clientBranchTitles = [
      "native favorite-snack-house: SDK convergence and independent replayable branch",
      "native rain-shelter-comfort: SDK convergence and independent replayable branch",
      "native food-decay-and-conservation: SDK convergence and independent replayable branch",
      "native cedar-growth: SDK convergence and independent replayable branch",
      "native birth-and-parentage: SDK convergence and independent replayable branch",
      "native social-learning: SDK convergence and independent replayable branch",
      "native death-and-successor: SDK convergence and independent replayable branch",
      "native months-fast-forward: SDK convergence and independent replayable branch",
      "native differential-perception: SDK convergence and independent replayable branch",
      "native fixture/neutral-conformance: SDK convergence and independent replayable branch",
      "native playground/weathered-rock: SDK convergence and independent replayable branch",
      "native mirror-room/mirror-room-surviving-testimony: SDK convergence and independent replayable branch",
      "native mirror-room/mirror-room-traces: SDK convergence and independent replayable branch",
    ];
    expect(parents["scenario-client-branch"]).toEqual(
      clientBranchTitles.map((title) => ["scenario-client-branch.long-run.test.ts", title]),
    );
    expect(laneCommand("scenario-client-branch", "/tmp/client-branch")).toEqual([
      "pnpm",
      "exec",
      "vitest",
      "run",
      "--config",
      "apps/runtime/vitest.long-run.config.ts",
      "apps/runtime/test/scenario-client-branch.long-run.test.ts",
      "-t",
      `(?:${clientBranchTitles.join("|")})$`,
      "--reporter=default",
      "--reporter=json",
      "--outputFile.json=/tmp/client-branch/parents.json",
    ]);
    expect(result.lanes.find(({ id }) => id === "scenario-client-branch").coverage.parents).toEqual(
      clientBranchTitles.map((title) => `scenario-client-branch.long-run.test.ts::${title}`).sort(),
    );
    await expect(
      readDistributedLongRun(directory, candidate, { ...execution, runAttempt: "2" }),
    ).rejects.toThrow(/runAttempt/);
    const plan = await coveragePlan(root);
    expect(parents["other-native"]).toEqual(
      expect.arrayContaining([
        ["native-parity.long-run.test.ts", "runs every fixture/routines scenario natively"],
        ["native-parity.long-run.test.ts", "runs the fixture/routines rule scenarios natively"],
        [
          "autonomous-parity.long-run.test.ts",
          "owns bounded fixture/routines native process and disposable PostgreSQL",
        ],
      ]),
    );
    const rainGolden = JSON.parse(
      await readFile(path.join(root, "worlds/fixture/routines/goldens/family-rain.json"), "utf8"),
    );
    expect(plan["other-native"].native["parity fixture/routines/family-rain:main"]).toBe(
      rainGolden.runs[0].finalStateHash,
    );
    expect(plan["other-native"].governed).toContain("rule fixture/routines/family-rain:main");
    for (const run of ["main", "aggregate"])
      expect(plan["other-native"].native).toHaveProperty(
        `parity fixture/routines/long-run-30-days:${run}`,
        null,
      );
    const clientBranchRuns = [
      "favorite-snack-house:main",
      "rain-shelter-comfort:main",
      "rain-shelter-comfort:offline",
      "food-decay-and-conservation:main",
      "cedar-growth:main",
      "cedar-growth:offline",
      "birth-and-parentage:main",
      "birth-and-parentage:uninterrupted",
      "social-learning:main",
      "death-and-successor:main",
      "months-fast-forward:main",
      "months-fast-forward:halves",
      "differential-perception:main",
    ];
    expect(plan["scenario-client-branch"]).toEqual({
      native: Object.fromEntries([
        ...clientBranchRuns.map((run) => [`parity fixture/reference/${run}`, null]),
        ["parity fixture/neutral-conformance:main", null],
        ["parity playground/weathered-rock:main", null],
        ["parity mirror-room/mirror-room-surviving-testimony:main", null],
        ["parity mirror-room/mirror-room-traces:main", null],
      ]),
      governed: [
        ...clientBranchRuns.flatMap((run) => [
          `relationship fixture/reference/${run}`,
          `learned fixture/reference/${run}`,
        ]),
        "relationship fixture/neutral-conformance:main",
        "relationship playground/weathered-rock:main",
        "relationship mirror-room/mirror-room-surviving-testimony:main",
        "learned mirror-room/mirror-room-surviving-testimony:main",
        "relationship mirror-room/mirror-room-traces:main",
        "learned mirror-room/mirror-room-traces:main",
      ],
      autonomous: [],
      journal: {},
    });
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
