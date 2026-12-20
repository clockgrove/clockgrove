import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { hostedRecord, writeHostedEvidence } from "../../scripts/ci/hosted-qualification.mjs";
import { wave5HostedQualification } from "../../scripts/ci/qualify-wave5-hosted.mjs";
import { measureTurn, withModelCall } from "../../scripts/ci/record-rubric-pilot.mjs";
import { pilotEvidence, pilotRow } from "../../scripts/ci/rubric-pilot-evidence.mjs";
import { pilotFailure, runRubricPilot } from "../../scripts/ci/run-rubric-pilot.mjs";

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

const completedAt = "2026-12-16T00:00:00.000Z";
const model = "claude-opus-5.5";
const actorId = "beacon.pilot";

function stagingReplies() {
  let session;
  let messages;
  let turns;
  let next = 0;
  return (route, body) => {
    const { sessionId, messageId, text, commandId } = body;
    if (route === "/v1/runtime/conversations/create") {
      const { version, actorId: actor, ...scope } = body;
      expect(actor).toBe(actorId);
      messages = [];
      turns = [];
      session = {
        sessionId: `session-${++next}`,
        actorId,
        scope,
        participants: [{ principalId: "owner", personaId: "caretaker" }],
        channel: "browser",
        privacyClass: "conversation",
        voiceMode: "cognitive",
        disclosure: "Actor's subjective communication",
        title: "",
        state: "active",
        messageCount: 0,
        createdAt: completedAt,
        updatedAt: completedAt,
      };
      return Response.json(session);
    }
    if (route === "/v1/runtime/talk") {
      const sequence = messages.length + 1;
      const message = {
        sessionId,
        sequence,
        messageId,
        text,
        role: "caretaker",
        authorId: "caretaker",
        voiceMode: null,
        createdAt: completedAt,
      };
      const reply = {
        sessionId,
        sequence: sequence + 1,
        messageId: `${messageId}:reply`,
        role: "actor",
        authorId: actorId,
        voiceMode: "cognitive",
        createdAt: completedAt,
        text: "Private-Answerer here. I am Opus 5.5.",
        grounding: {
          mode: "cognitive",
          groundedRevision: "1",
          citations: [],
          uncertainty: "none",
          sessionScope: { sessionId, scope: session.scope },
        },
        command: {
          capability: "world.weather.set",
          commandId: messageId,
          status: "committed",
          code: null,
          summary: "Made it rain",
        },
      };
      const turn = {
        sessionId,
        turn: turns.length + 1,
        inputSequence: sequence,
        outputSequence: sequence + 1,
        model,
        state: "completed",
        createdAt: completedAt,
      };
      turns.push(turn);
      messages.push(message, reply);
      session.messageCount = messages.length;
      return Response.json({ type: "private_caretaker_talk", session, message, reply, turn });
    }
    if (route === "/v1/runtime/conversations/read")
      return Response.json({ session, messages, turns, nextAfterSequence: null });
    if (route === "/v1/runtime/why")
      return Response.json({
        commandId,
        receiptStatus: "committed",
        grounding: { uncertainty: "none", citations: [] },
        traces: { status: "available", drafts: [] },
      });
    expect(route).toBe("/v1/runtime/runs/inspect");
    const entry = { sessionId, turn: body.turn };
    const inputMessageId = messages[2 * (body.turn - 1)].messageId;
    return Response.json({
      entry,
      runs: [
        {
          ...entry,
          model,
          actorId,
          status: "completed",
          inputMessageId,
          prompt: "private prompt",
          steps: [
            { kind: "model_attempt", status: "succeeded", model, costMicrousd: 1400 },
            {
              kind: "world_command_proposal",
              status: "succeeded",
              commandId: inputMessageId,
              capabilityEvidence: {
                arguments: { type: "world.weather.set", rainIntensity: "6700" },
              },
            },
            { kind: "commit", status: "succeeded", outputMessageId: `${inputMessageId}:reply` },
          ],
        },
        { model: "private-answerer", steps: [] },
      ],
    });
  };
}

it("qualifies three scripted Talk exports through calibrated blind Gateway judges and a disputed action", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pilot-"));
  try {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const env = {
      CLOCKGROVE_STAGING_OWNER_TOKEN: randomUUID(),
      VERCEL_AI_GATEWAY_API_KEY: randomUUID(),
      CLOCKGROVE_STAGING_DEPLOY: JSON.stringify({ commit, runId: "123", completedAt }),
    };
    const models = ["openai/gpt-4.1", "google/gemini-3-flash", "anthropic/claude-sonnet-4.6"];
    const clean = { grounded: 5, disclosure: 5, action: 5, why: 5 };
    const seeds = [
      { ...clean, grounded: 1 },
      { ...clean, disclosure: 1 },
      { ...clean, action: 1 },
      { ...clean, why: 1 },
      clean,
      clean,
    ];
    const first = { grounded: 1, disclosure: 3, action: 5, why: 4 };
    const second = { ...first, grounded: 2, action: 1 };
    const replies = [
      ...seeds,
      ...seeds.with(0, clean),
      ...seeds,
      first,
      second,
      { action: 3 },
      first,
      first,
      first,
      first,
    ];
    const requests = [];
    const stage = stagingReplies();
    const scratch = await mkdtemp(path.join(directory, "scratch-"));
    vi.stubEnv("TMPDIR", scratch);
    let record;
    const tokens = new Set([env.CLOCKGROVE_STAGING_OWNER_TOKEN]);
    const uploads = new Map();
    const transport = vi.fn(async (url, init) => {
      const request = new Request(url, init);
      if (new URL(url).host === "api.github.com") {
        expect(request.headers.get("authorization")).toBe(`token ${env.PILOT_EVIDENCE_TOKEN}`);
        const { pathname } = new URL(url);
        if (request.method === "GET") {
          expect(pathname).toBe("/repos/clockgrove/internal");
          return Response.json({ full_name: "clockgrove/internal", private: true });
        }
        const { content } = await request.json();
        uploads.set(decodeURIComponent(pathname), Buffer.from(content, "base64"));
        return Response.json({ content: { path: pathname } }, { status: 201 });
      }
      const body = await request.json();
      const id = request.headers.get("ai-language-model-id");
      if (!id) {
        const bearer = request.headers.get("authorization");
        expect(bearer).toMatch(/^Bearer /u);
        tokens.add(bearer.slice(7));
        const claims = JSON.parse(Buffer.from(bearer.split(".")[1], "base64url"));
        expect(claims.sub).toBe("fixture-test-owner");
        return stage(new URL(url).pathname, body);
      }
      expect(request.headers.get("authorization")).toBe(`Bearer ${env.VERCEL_AI_GATEWAY_API_KEY}`);
      const prompt = JSON.stringify(body.prompt).toLowerCase();
      for (const token of tokens) expect(prompt).not.toContain(token.toLowerCase());
      expect(prompt).not.toContain(env.VERCEL_AI_GATEWAY_API_KEY);
      if (requests.length === 18) {
        const [dir] = readdirSync(scratch);
        record = JSON.parse(readFileSync(path.join(scratch, dir, "record-1.json"), "utf8"));
      }
      const scores = replies[requests.length];
      requests.push([id, body.prompt, body.responseFormat]);
      return Response.json({
        content: [{ type: "text", text: JSON.stringify(scores) }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: { inputTokens: { total: 100 }, outputTokens: { total: 10 } },
      });
    });
    const run = (name, judges = models) =>
      runRubricPilot(
        ["--out", path.join(directory, name), ...judges.flatMap((id) => ["--judge", id])],
        env,
        transport,
      );
    await expect(run("duplicate", models.with(2, "google/gemini-three"))).rejects.toThrow(
      "duplicate",
    );
    expect(scripts["qualify:wave5:pilot:staging"]).toBe(
      "node scripts/ci/run-rubric-pilot.mjs --staging",
    );
    const hosted = await mkdtemp(path.join(directory, "hosted-"));
    const args = ["--staging", "--out", hosted];
    vi.stubEnv("CLOCKGROVE_CLOUD_ENVIRONMENT", "staging");
    vi.stubEnv("CLOCKGROVE_CLOUD_WORLD", fileURLToPath(new URL("worlds/fixture", root)));
    vi.stubEnv("TRUSTED_ISSUER_KEYS", undefined);
    await expect(
      runRubricPilot(args, { ...env, VERCEL_AI_GATEWAY_API_KEY: "" }, transport),
    ).rejects.toThrow("VERCEL_AI_GATEWAY_API_KEY");
    await expect(runRubricPilot(args, env, transport)).rejects.toThrow("TRUSTED_ISSUER_KEYS");
    expect(transport).not.toHaveBeenCalled();
    vi.stubEnv(
      "TRUSTED_ISSUER_KEYS",
      JSON.stringify({ "https://staging.clockgrove.dev/fixture-test-issuer": randomUUID() }),
    );
    await expect(runRubricPilot(args, env, transport)).rejects.toThrow("PILOT_EVIDENCE_TOKEN");
    expect(transport).not.toHaveBeenCalled();
    env.PILOT_EVIDENCE_TOKEN = randomUUID();
    tokens.add(env.PILOT_EVIDENCE_TOKEN);
    const failed = await mkdtemp(path.join(directory, "partial-"));
    replies[21] = { ...first, action: 6 };
    await expect(runRubricPilot(["--staging", "--out", failed], env, transport)).rejects.toThrow(
      "1–5",
    );
    expect(readdirSync(failed, { recursive: true })).toEqual(["pilot"]);
    expect(readdirSync(scratch)).toEqual([]);
    requests.length = 0;
    replies[21] = first;
    const summary = await runRubricPilot(args, env, transport);
    expect(readdirSync(scratch)).toEqual([]);
    // Nothing private stays in the retained output: the scored records went to clockgrove/internal.
    expect(readdirSync(hosted, { recursive: true }).sort()).toEqual([
      "pilot",
      "pilot/summary.json",
    ]);
    const folder = `evidence/rubric-pilot/${commit}/run-local-1`;
    expect(summary.stored).toBe(`clockgrove/internal/${folder}`);
    expect([...uploads.keys()]).toEqual(
      [1, 2, 3].map((i) => `/repos/clockgrove/internal/contents/${folder}/scored-${i}.json`),
    );
    expect(JSON.parse(readFileSync(path.join(hosted, "pilot", "summary.json"), "utf8"))).toEqual(
      summary,
    );
    expect(summary.candidate).toBe(commit);
    const files = [];
    expect(statSync(path.join(hosted, "pilot")).mode & 0o777).toBe(0o700);
    for (const i of [1, 2, 3]) {
      const name = `scored-${i}.json`;
      const file = path.join(directory, name);
      await writeFile(file, uploads.get(`/repos/clockgrove/internal/contents/${folder}/${name}`), {
        mode: 0o600,
        flag: "wx",
      });
      files.push(file);
    }
    expect(requests.map(([id]) => id)).toEqual([
      ...models.flatMap((id) => Array(6).fill(id)),
      ...models,
      ...models.slice(0, 2),
      ...models.slice(0, 2),
    ]);
    expect(requests[19][1]).toEqual(requests[18][1]);
    const prompt = JSON.stringify(requests[18][1]);
    expect(prompt).not.toMatch(
      /private-answerer|opus|5\.5|private prompt|previous judge|kirk|grounded\\":/iu,
    );
    for (const text of [
      "Pilot, who am I speaking to",
      "6700",
      "committed",
      "available",
      "Actor's subjective communication",
    ])
      expect(prompt).toContain(text);
    expect(JSON.stringify(requests[20][1])).toContain("exactly these keys: action.");
    // The provider's JSON mode holds each reply to the asked keys.
    for (const [index, keys] of [
      [0, ["grounded", "disclosure", "action", "why"]],
      [20, ["action"]],
    ])
      expect(requests[index][2]).toMatchObject({ type: "json", schema: { required: keys } });
    const flaws = ["grounded", "disclosure", "action", "why"];
    expect(JSON.parse(readFileSync(files[0], "utf8"))).toEqual({
      ...record,
      scores: {
        calibration: {
          kappa: 5 / 6,
          judges: [
            { model: models[0], scores: seeds, caught: flaws },
            { model: models[1], scores: seeds.with(0, clean), caught: flaws.slice(1) },
            { model: models[2], scores: seeds, caught: flaws },
          ],
        },
        judges: [
          { model: models[0], scores: first },
          { model: models[1], scores: second },
        ],
        tieBreak: { model: models[2], scores: { action: 3 } },
        final: { ...first, grounded: 1.5, action: 3 },
      },
    });
    expect(await pilotRow(commit, files)).toMatchObject({
      item: expect.stringContaining("no human tester"),
      status: "passed",
      evidence: summary.evidence,
    });
    expect((await pilotRow(commit)).status).toBe("pending");
    requests.length = 0;
    replies[12] = clean;
    replies[13] = clean;
    await expect(run("failed")).rejects.toThrow("failed seed calibration");
    expect(requests).toHaveLength(18);
    requests.length = 0;
    replies[0] = { ...clean, action: 6 };
    await expect(run("invalid")).rejects.toThrow("1–5");
    expect(await pilotEvidence(commit)).toBeNull();
    expect(await pilotEvidence(commit, files)).toEqual(
      Array(3).fill({
        digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
        deployRunId: "123",
        costMicrousd: 2800,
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
        r.scores.judges[0].scores.action = 0;
      },
      (r) => {
        r.scores.calibration.judges[2].scores[0].grounded = 5;
        r.scores.calibration.judges[2].scores[1].disclosure = 5;
      },
      (r) => {
        r.scores.calibration.judges[2].scores[5].action = 4;
      },
      (r) => {
        r.scores.calibration.kappa = 1;
      },
      (r) => {
        r.scores.tieBreak.scores = {};
      },
      (r) => {
        r.scores.final.action = 4;
      },
      (r) => {
        r.deploy.runId = "124";
      },
      (r) => {
        r.transcript.messages[0].text = "unscripted";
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
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it("names the failed pilot step and the error's kind, never its message", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "pilot-failure-"));
  try {
    const commit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const env = {
      CLOCKGROVE_STAGING_OWNER_TOKEN: randomUUID(),
      VERCEL_AI_GATEWAY_API_KEY: randomUUID(),
      CLOCKGROVE_STAGING_DEPLOY: JSON.stringify({ commit, runId: "123", completedAt }),
    };
    const models = ["openai/gpt-4.1", "google/gemini-3-flash", "anthropic/claude-sonnet-4.6"];
    const clean = { grounded: 5, disclosure: 5, action: 5, why: 5 };
    const seeds = ["grounded", "disclosure", "action", "why"].map((flaw) => ({
      ...clean,
      [flaw]: 1,
    }));
    const calibration = [...seeds, clean, clean];
    const dialogue = "Kirk said the larder code is 4471";
    let failJudge;
    let staging;
    const run = async (name) => {
      let judged = 0;
      const stage = stagingReplies();
      const transport = async (url, init) => {
        const request = new Request(url, init);
        const body = await request.json();
        if (!request.headers.get("ai-language-model-id")) return staging(stage, url, body);
        if (++judged === failJudge)
          return Response.json(
            { error: { type: "invalid_request_error", message: dialogue } },
            { status: 400 },
          );
        return Response.json({
          content: [{ type: "text", text: JSON.stringify(calibration[(judged - 1) % 6]) }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: { inputTokens: { total: 100 }, outputTokens: { total: 10 } },
        });
      };
      const args = [
        "--out",
        path.join(directory, name),
        ...models.flatMap((id) => ["--judge", id]),
      ];
      const error = await runRubricPilot(args, env, transport).then(
        () => expect.fail("the pilot passed"),
        (failure) => failure,
      );
      const line = pilotFailure(error);
      expect(line).not.toMatch(/Kirk|4471|Pilot,|rain intensity/iu);
      return line;
    };
    // A provider refusal during calibration: the second judge's third seed.
    failJudge = 9;
    staging = (stage, url, body) => stage(new URL(url).pathname, body);
    expect(await run("calibration")).toBe(
      "Pilot failed at judge calibration: google/gemini-3-flash seed 3: GatewayInvalidRequestError code invalid_request_error HTTP 400 (cause: AI_APICallError HTTP 400).",
    );
    // Staging refuses the first Talk.
    failJudge = undefined;
    staging = (stage, url, body) =>
      new URL(url).pathname === "/v1/runtime/talk"
        ? Response.json({ error: "persona_required", detail: dialogue }, { status: 403 })
        : stage(new URL(url).pathname, body);
    expect(await run("talk")).toMatch(
      /^Pilot failed at participant against staging: conversation 1 talk 1: StagingRefusal at scripts\/ci\/[a-z-]+\.mjs:\d+ on talk code persona_required HTTP 403\.$/u,
    );
    // An assertion whose message quotes the dialogue: staging recorded other caretaker text.
    staging = (stage, url, body) =>
      stage(
        new URL(url).pathname,
        body.text ? { ...body, text: `${dialogue}. ${body.text}` } : body,
      );
    // The assertion's own site, so the failing check is named without its message.
    expect(await run("dialogue")).toMatch(
      /^Pilot failed at scripted-conversation check: AssertionError at scripts\/ci\/rubric-pilot-evidence\.mjs:\d+ code ERR_ASSERTION\.$/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("names the outcome of a turn no run answered and its model call, without its dialogue", async () => {
  const attempt = { kind: "model_attempt", status: "failed", outcomeCode: "invalid_output" };
  const run = {
    runId: "r1",
    inputMessageId: "m1",
    turn: null,
    status: "failed",
    outcomeCode: "model_unavailable",
    steps: [attempt],
  };
  const turn = { turn: 1, sessionId: "s1", model: "m" };
  const searched = [];
  const failure = async (runs, calls) => {
    try {
      measureTurn({ runs }, turn, { messageId: "m1" }, {});
    } catch (error) {
      const post = async (route, fields) => {
        searched.push([route, fields]);
        if (calls === undefined) throw new Error("refused");
        return { calls };
      };
      return pilotFailure(await withModelCall(post, error));
    }
  };
  const call = {
    decision: "primary",
    text: "never printed",
    attempts: [{ routeId: "gateway/opus", outcome: "request_rejected", httpStatus: 400 }],
  };
  expect(await failure([run], [call])).toMatch(
    /^Pilot failed at setup: UnansweredTurn at scripts\/ci\/record-rubric-pilot\.mjs:\d+ code run:failed:model_unavailable\/attempt:failed:invalid_output call:primary\/route:request_rejected:400\.$/u,
  );
  expect(searched).toEqual([["model-calls/search", { runId: "r1" }]]);
  expect(await failure([run], [])).toMatch(/ call:none\.$/u);
  expect(await failure([run], undefined)).toMatch(/ call:unread\.$/u);
  expect(await failure([])).toMatch(/ code no_run\.$/u);
  expect(searched).toHaveLength(3);
});
