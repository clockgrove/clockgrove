import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { hostedRecord, writeHostedEvidence } from "../../scripts/ci/hosted-qualification.mjs";
import { wave5HostedRows } from "../../scripts/ci/wave5-hosted.mjs";

// Issue 169: qualify:wave5 is only as honest as its matrix. Every cited marker must still be in its
// file, every cited file must be run by a suite of the run, each suite's files must be the ones its
// package.json command runs, and every §17 suite and scenario, fiber phase and §17 wake kind, and
// security fixture must have its row.
const root = new URL("../../", import.meta.url);
const read = (file) => readFileSync(new URL(file, root), "utf8");
const matrix = JSON.parse(read("scripts/ci/qualify-wave5-scenarios.json"));
const scripts = JSON.parse(read("package.json")).scripts;
const tracked = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter((file) => /\.test\.(ts|mjs)$/u.test(file));
const suites = matrix.suites.map((suite) => ({
  ...suite,
  patterns: suite.files.map((pattern) => new RegExp(pattern, "u")),
}));
/** §17 lists 16 scenarios; pinned so a dropped scenario row fails. */
const SCENARIOS = 16;
const rows = [
  ...matrix.scenarios,
  ...matrix.crashMatrix,
  ...matrix.securityFixtures,
  ...matrix.securityGates,
  ...matrix.outcomeRows,
  ...matrix.exitItems,
];

it("cites only present markers in files a suite of the run runs", () => {
  const missing = rows.flatMap(({ id, evidence }) =>
    evidence
      .filter(({ file, marker }) => !read(file).includes(marker))
      .map(({ file }) => `${id} ${file}`),
  );
  const outside = rows.flatMap(({ id, evidence }) =>
    evidence
      .filter(({ file }) => !suites.some(({ patterns }) => patterns.some((p) => p.test(file))))
      .map(({ file }) => `${id} ${file}`),
  );
  expect({ missing, outside }).toEqual({ missing: [], outside: [] });
  for (const row of rows) {
    expect(["full", "partial", "gap"]).toContain(row.coverage);
    if (row.coverage !== "full") expect(row.deviation, row.id).toMatch(/\S/u);
    if (row.notApplicable) expect(row.evidence, row.id).toEqual([]);
  }
});

it("runs exactly the files each suite's package.json command names", () => {
  /** The tracked test files one `vitest run` command selects by its --root and filters. */
  const selected = (command) => {
    const words = command.trim().split(/\s+/u).slice(2);
    let base = "";
    const filters = [];
    for (let index = 0; index < words.length; index += 1) {
      if (words[index] === "--root") base = `${words[++index]}/`;
      else if (["--config", "--project"].includes(words[index])) index += 1;
      else if (words[index].startsWith("--")) continue;
      else filters.push(words[index]);
    }
    return tracked.filter(
      (file) =>
        file.startsWith(base) &&
        (filters.length === 0 || filters.some((filter) => file.includes(filter))),
    );
  };
  for (const suite of suites.filter(({ name }) => name !== "test:db")) {
    const byCommand = scripts[suite.name].split("&&").flatMap(selected).sort();
    const byPattern = tracked.filter((file) => suite.patterns.some((p) => p.test(file))).sort();
    expect(byCommand, suite.name).toEqual(byPattern);
    expect(byCommand.length, suite.name).toBeGreaterThan(0);
  }
});

it("maps every §17 suite and scenario, fiber phase, wake kind and security fixture", () => {
  const required = matrix.commands;
  // The browser suites are not the engine's: the engine has no user interface.
  const pending = matrix.notEngineSuites;
  expect(pending).toEqual(["test:e2e:chat", "test:e2e:approvals"]);
  expect(suites.map(({ name }) => name)).toEqual([
    ...required.filter((name) => name !== "qualify:wave5:staging" && !pending.includes(name)),
    "test:db",
  ]);
  expect(matrix.scenarios.map(({ id }) => id)).toEqual(
    Array.from({ length: SCENARIOS }, (_, index) => `S${index + 1}`),
  );
  const phases = [
    ...read("packages/contracts/src/turn-fibers.ts")
      .slice(read("packages/contracts/src/turn-fibers.ts").indexOf("TURN_PHASES"))
      .split("]")[0]
      .matchAll(/"([a-z_]+)"/gu),
  ].map((match) => match[1]);
  expect(matrix.fiberPhases).toEqual(phases);
  const inFlight = phases.filter((phase) => !matrix.terminalPhases.includes(phase));
  const crash = matrix.crashMatrix.map(({ id }) => id);
  expect(inFlight.filter((phase) => !crash.includes(`F-${phase}`))).toEqual([]);
  expect(inFlight).toContain("tool_waiting");
  expect(inFlight).toContain("approval_waiting");
  for (const kind of ["direct-message", "perception", "subscription", "heartbeat"])
    expect(crash).toContain(`W-${kind}`);
  expect(matrix.securityFixtures.map(({ id }) => id)).toEqual([
    "SEC-malicious-schema",
    "SEC-prompt-injection",
    "SEC-oversized-response",
    "SEC-redirect",
    "SEC-ssrf",
    "SEC-dns-rebinding",
    "SEC-revocation-during-wait",
    "SEC-result-widens-grants",
    "SEC-secrets-canary",
  ]);
});

it("credits both hosted rows only to a passing Wave 5 finish on this candidate", async () => {
  const candidate = { commit: "a".repeat(40), clean: true };
  const deploy = { runId: "42", commit: candidate.commit, completedAt: "2026-12-15T00:00:00Z" };
  const command = "qualify:wave5:staging";
  const record = hostedRecord({
    command,
    candidate: candidate.commit,
    deploy,
    qualification: { runId: "43" },
  });
  const pending = await wave5HostedRows(undefined, candidate);
  expect(
    pending.map(({ item, status, ownerIssue, evidence }) => [item, status, ownerIssue, evidence]),
  ).toEqual([
    [command, "pending", 1344, null],
    ["scene-socket hibernation", "pending", 1344, null],
    ["real-provider staging tests", "pending", 3, null],
    ["hosted MCP egress", "pending", 731, null],
  ]);
  const directory = await mkdtemp(path.join(tmpdir(), "wave5-evidence-"));
  try {
    const digest = await writeHostedEvidence(directory, record);
    const evidence = { command, run: "43", digest, candidate: candidate.commit, deploy };
    expect(await wave5HostedRows(directory, candidate)).toEqual([
      { ...pending[0], status: "passed", evidence },
      { ...pending[1], status: "passed", evidence },
      ...pending.slice(2),
    ]);
    await expect(
      wave5HostedRows(directory, { ...candidate, commit: "b".repeat(40) }),
    ).rejects.toThrow("another candidate");
    await rm(path.join(directory, "hosted-evidence.json"));
    await writeHostedEvidence(directory, { ...record, outcome: "failed" });
    await expect(wave5HostedRows(directory, candidate)).rejects.toThrow("did not pass");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
