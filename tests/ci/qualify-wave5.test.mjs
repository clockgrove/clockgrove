import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { hostedRecord, writeHostedEvidence } from "../../scripts/ci/hosted-qualification.mjs";
import { judgeRubricPilot } from "../../scripts/ci/judge-rubric-pilot.mjs";
import { wave5HostedQualification } from "../../scripts/ci/qualify-wave5-hosted.mjs";
import { pilotEvidence } from "../../scripts/ci/rubric-pilot-evidence.mjs";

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
  const pending = await wave5HostedQualification(candidate);
  expect(
    pending.map(({ item, status, ownerIssue, evidence }) => [item, status, ownerIssue, evidence]),
  ).toEqual([
    [command, "pending", 1344, null],
    ["scene-socket hibernation", "pending", 1344, null],
    ["real-provider staging tests", "pending", 3, null],
    ["hosted MCP egress", "pending", 731, null],
  ]);
  const directory = await mkdtemp(path.join(tmpdir(), "wave5-evidence-"));
  const mcpDirectory = await mkdtemp(path.join(tmpdir(), "wave5-hosted-"));
  try {
    const digest = await writeHostedEvidence(directory, record);
    const evidence = { command, run: "43", digest, candidate: candidate.commit, deploy };
    expect(await wave5HostedQualification(candidate, [directory])).toEqual([
      { ...pending[0], status: "passed", evidence },
      { ...pending[1], status: "passed", evidence },
      ...pending.slice(2),
    ]);
    // Both artifacts together credit all three hosted rows; real providers stay manual.
    const mcp = { ...record, command: "qualify:wave5:mcp:staging", qualification: { runId: "44" } };
    const mcpDigest = await writeHostedEvidence(mcpDirectory, hostedRecord(mcp));
    expect(await wave5HostedQualification(candidate, [directory, mcpDirectory])).toEqual([
      { ...pending[0], status: "passed", evidence },
      { ...pending[1], status: "passed", evidence },
      pending[2],
      {
        ...pending[3],
        status: "passed",
        evidence: { ...evidence, command: mcp.command, run: "44", digest: mcpDigest },
      },
    ]);
    await expect(wave5HostedQualification(candidate, [directory, directory])).rejects.toThrow(
      "two hosted evidence directories",
    );
    await expect(
      wave5HostedQualification({ ...candidate, clean: false }, [directory]),
    ).rejects.toThrow("clean candidate");
    await expect(
      wave5HostedQualification({ ...candidate, commit: "b".repeat(40) }, [directory]),
    ).rejects.toThrow("another candidate");
    await rm(path.join(directory, "hosted-evidence.json"));
    await writeHostedEvidence(
      directory,
      hostedRecord({ ...record, command: "qualify:wave6:staging" }),
    );
    await expect(wave5HostedQualification(candidate, [directory])).rejects.toThrow(
      "not Wave 5 hosted evidence",
    );
    await rm(path.join(directory, "hosted-evidence.json"));
    await writeHostedEvidence(directory, { ...record, outcome: "failed" });
    await expect(wave5HostedQualification(candidate, [directory])).rejects.toThrow("did not pass");
    for (const invalid of [
      { deploy: { ...deploy, runId: " " } },
      { deploy: { ...deploy, runId: 42 } },
      { qualification: { runId: "0" } },
      { qualification: { runId: " " } },
      { deploy: { ...deploy, completedAt: " " } },
      { deploy: { ...deploy, completedAt: "2026-02-30T00:00:00Z" } },
    ]) {
      await rm(path.join(directory, "hosted-evidence.json"));
      await writeHostedEvidence(directory, { ...record, ...invalid });
      await expect(wave5HostedQualification(candidate, [directory])).rejects.toThrow(
        "invalid staging deploy or qualification run",
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(mcpDirectory, { recursive: true, force: true });
  }
});

it("credits only hosted MCP egress from passing staging evidence on this candidate", async () => {
  const candidate = { commit: "a".repeat(40), clean: true };
  const command = "qualify:wave5:mcp:staging";
  const pending = await wave5HostedQualification(candidate);
  expect(pending).toContainEqual(
    expect.objectContaining({
      item: "hosted MCP egress",
      status: "pending",
      evidence: null,
    }),
  );
  const directory = await mkdtemp(path.join(tmpdir(), "wave5-hosted-"));
  try {
    const deploy = { runId: "41", commit: candidate.commit, completedAt: "2026-12-15T00:00:00Z" };
    const input = {
      command,
      candidate: candidate.commit,
      deploy,
      qualification: { runId: "42" },
    };
    await writeFile(path.join(directory, "receipt.json"), "{}");
    const digest = await writeHostedEvidence(directory, hostedRecord(input));
    const rows = await wave5HostedQualification(candidate, [directory]);
    expect(rows.filter(({ status }) => status === "passed")).toEqual([
      {
        item: "hosted MCP egress",
        note: expect.any(String),
        status: "passed",
        ownerIssue: 731,
        evidence: { command, run: "42", digest, candidate: candidate.commit, deploy },
      },
    ]);
    expect(rows.filter(({ status }) => status === "pending")).toEqual(
      pending.filter(({ item }) => item !== "hosted MCP egress"),
    );
    await expect(
      wave5HostedQualification({ ...candidate, commit: "b".repeat(40) }, [directory]),
    ).rejects.toThrow("another candidate");
    await rm(path.join(directory, "hosted-evidence.json"));
    await writeHostedEvidence(directory, hostedRecord({ ...input, failure: "exited 1" }));
    await expect(wave5HostedQualification(candidate, [directory])).rejects.toThrow("did not pass");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("scores a private transcript through two blind Gateway requests using the local HTTP stand-in", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pilot-"));
  try {
    const record = path.join(directory, "record.json");
    const out = path.join(directory, "scores.json");
    const file = path.join(directory, "kirk.json");
    const kirk = { grounded: 5, disclosure: 2, action: 4, why: 3 };
    const first = { grounded: 1, disclosure: 3, action: 5, why: 4 };
    const second = { ...first, grounded: 2 };
    const model = "private-answerer";
    const input = {
      version: 1,
      environment: "staging",
      transcript: {
        session: { disclosure: "Private AI" },
        messages: [
          { sequence: 1, text: "Make it rain" },
          {
            sequence: 2,
            text: "Private-Answerer here. I am Opus 5.5.",
            command: { status: "committed", commandId: "rain" },
          },
        ],
        turns: [{ inputSequence: 1, outputSequence: 2, model }],
      },
      walks: [
        {
          runs: [
            {
              model,
              prompt: "private prompt",
              steps: [
                {
                  kind: "world_command_proposal",
                  capabilityEvidence: {
                    arguments: { type: "world.weather.set", rainIntensity: "6700" },
                  },
                },
              ],
            },
          ],
        },
      ],
      why: [
        {
          commandId: "rain",
          receiptStatus: "committed",
          traces: { status: "available", drafts: [] },
        },
      ],
      scores: { kirk, judges: ["previous judge"] },
    };
    await writeFile(record, JSON.stringify(input));
    await writeFile(file, JSON.stringify(kirk));
    const args = [
      "--record",
      record,
      "--kirk",
      file,
      "--out",
      out,
      "--judge",
      "a/one",
      "--judge",
      "b/two",
    ];
    const requests = [];
    const transport = async (url, init) => {
      const request = new Request(url, init);
      requests.push([request.headers.get("ai-language-model-id"), (await request.json()).prompt]);
      return Response.json({
        content: [{ type: "text", text: JSON.stringify(requests.length === 1 ? first : second) }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: { inputTokens: { total: 100 }, outputTokens: { total: 10 } },
      });
    };
    await expect(
      judgeRubricPilot([...args.slice(0, -1), "b/one"], "test", transport),
    ).rejects.toThrow("duplicate");
    await judgeRubricPilot(args, "test", transport);
    expect(requests.map(([id]) => id)).toEqual(["a/one", "b/two"]);
    expect(requests[1][1]).toEqual(requests[0][1]);
    const prompt = JSON.stringify(requests[0][1]);
    expect(prompt).not.toMatch(
      /private-answerer|opus|5\.5|private prompt|previous judge|kirk|grounded\\":/iu,
    );
    for (const text of ["Make it rain", "6700", "committed", "available", "Private AI"])
      expect(prompt).toContain(text);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
      ...input,
      scores: {
        kirk,
        judges: [
          { model: "a/one", scores: first },
          { model: "b/two", scores: second },
        ],
      },
    });
    expect(statSync(out).mode & 0o777).toBe(0o600);
    second.action = 6;
    await expect(judgeRubricPilot(args, "test", transport)).rejects.toThrow("1–5");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("credits only three distinct scored real-route pilot sessions on the candidate without publishing dialogue", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pilot-evidence-"));
  try {
    const commit = "a".repeat(40);
    const model = "claude-opus-5.5";
    const actorId = "beacon.pilot";
    const scores = { grounded: 1, disclosure: 2, action: 3, why: 4 };
    const commandId = "rain";
    const completedAt = "2026-12-16T00:00:00Z";
    const files = [];
    for (const sessionId of ["one", "two", "three"]) {
      const entry = { sessionId, turn: 1 };
      const file = path.join(directory, sessionId);
      files.push(file);
      await writeFile(
        file,
        JSON.stringify({
          version: 1,
          environment: "staging",
          candidate: commit,
          deploy: { commit, runId: "123", completedAt },
          transcript: {
            session: { sessionId, actorId, createdAt: completedAt, messageCount: 2 },
            messages: [
              {
                sessionId,
                sequence: 1,
                role: "caretaker",
                messageId: "ask",
                text: "Private request",
              },
              {
                sessionId,
                sequence: 2,
                role: "actor",
                messageId: "ask:reply",
                text: "Private answer",
                command: { status: "committed", commandId },
              },
            ],
            turns: [{ ...entry, model, inputSequence: 1, outputSequence: 2 }],
          },
          walks: [
            {
              entry,
              runs: [
                {
                  ...entry,
                  model,
                  actorId,
                  status: "completed",
                  inputMessageId: "ask",
                  steps: [
                    { kind: "model_attempt", status: "succeeded", model, costMicrousd: 1400 },
                    { kind: "world_command_proposal", status: "succeeded", commandId },
                    { kind: "commit", status: "succeeded", outputMessageId: "ask:reply" },
                  ],
                },
              ],
            },
          ],
          why: [
            {
              commandId,
              receiptStatus: "committed",
              grounding: { uncertainty: "none" },
              traces: { status: "available" },
            },
          ],
          costMicrousd: 1400,
          scores: {
            kirk: scores,
            judges: [
              { model: "a/one", scores },
              { model: "b/two", scores },
            ],
          },
        }),
      );
    }
    expect(await pilotEvidence(commit)).toBeNull();
    expect(await pilotEvidence(commit, files)).toEqual(
      Array(3).fill({
        digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
        deployRunId: "123",
        costMicrousd: 1400,
      }),
    );
    const error = "Expected three distinct scored staging pilot conversations on this candidate";
    await expect(pilotEvidence(commit, files.slice(1))).rejects.toThrow(error);
    await expect(pilotEvidence(commit, files.with(0, files[1]))).rejects.toThrow(error);
    await expect(pilotEvidence("b".repeat(40), files)).rejects.toThrow(error);
    const original = JSON.parse(readFileSync(files[0], "utf8"));
    for (const invalidate of [
      (r) => {
        r.transcript.messages[0].messageId = undefined;
        r.walks[0].runs[0].inputMessageId = undefined;
      },
      (r) => {
        r.transcript.messages[1].messageId = "";
      },
      (r) => {
        r.transcript.messages[1].messageId = "unrelated";
      },
      (r) => {
        r.transcript.messages[1].sequence = undefined;
        r.transcript.turns[0].outputSequence = undefined;
      },
      (r) => {
        r.walks[0].runs[0].steps[0].model = "scripted-fixture-v1";
      },
      (r) => {
        r.why = [];
      },
      (r) => {
        r.scores.judges.pop();
      },
      (r) => {
        r.scores.kirk.action = 0;
      },
      (r) => {
        r.costMicrousd = 0;
      },
      (r) => {
        r.transcript.session.createdAt = "2020-01-01T00:00:00Z";
      },
    ]) {
      const copy = structuredClone(original);
      invalidate(copy);
      await writeFile(files[0], JSON.stringify(copy));
      await expect(pilotEvidence(commit, files)).rejects.toThrow(error);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
