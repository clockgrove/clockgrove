import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/**
 * Staging answered a pilot request with something other than its result: the route, the HTTP
 * status when there was one and the runtime's refusal code, none of which hold dialogue.
 */
export class StagingRefusal extends Error {
  name = "StagingRefusal";
  constructor(route, status, code) {
    super(`${route} refused${status === undefined ? "" : ` with HTTP ${status}`}`);
    this.route = route;
    this.status = status;
    this.code = typeof code === "string" ? code : undefined;
  }
}

/**
 * No run answered a turn the transcript holds: the status and outcome code of the run that took its
 * input and of that run's last model attempt, none of which hold dialogue.
 */
export class UnansweredTurn extends Error {
  name = "UnansweredTurn";
  constructor(run) {
    super("no run answered the turn");
    const attempt = run?.steps.findLast((step) => step.kind === "model_attempt");
    const state = (step) => `${step.status}:${step.outcomeCode ?? "none"}`;
    this.code = run
      ? [`run:${state(run)}`, ...(attempt ? [`attempt:${state(attempt)}`] : [])].join("/")
      : "no_run";
    this.runId = run?.runId;
  }
}

/**
 * The run's newest model call as `call:<decision>/route:<outcome>:<HTTP status>`, from its first
 * route attempt that did not complete (else its last); `call:none` when the run recorded no call.
 */
function modelCallCode(calls) {
  const [call] = calls;
  if (call === undefined) return "call:none";
  const attempt =
    call.attempts.find((entry) => entry.outcome !== "completed") ?? call.attempts.at(-1);
  return [
    `call:${call.decision}`,
    ...(attempt ? [`route:${attempt.outcome}:${attempt.httpStatus ?? "none"}`] : []),
  ].join("/");
}

/** Adds the unanswered run's model call to the failure, or `call:unread` if staging refused it. */
export async function withModelCall(post, error) {
  if (!(error instanceof UnansweredTurn) || error.runId === undefined) return error;
  try {
    error.modelCall = modelCallCode(
      (await post("model-calls/search", { runId: error.runId })).calls,
    );
  } catch {
    error.modelCall = "call:unread";
  }
  return error;
}

async function readTranscript(post, sessionId) {
  const messages = [];
  const turns = [];
  let session;
  let afterSequence = 0;
  do {
    const page = await post("conversations/read", { sessionId, afterSequence });
    session ??= page.session;
    assert.equal(session.sessionId, sessionId);
    assert.equal(session.actorId, "beacon.pilot");
    assert.deepEqual(page.session, session, "conversation changed during export");
    for (const message of page.messages) {
      assert.equal(message.sessionId, sessionId);
      assert.equal(message.sequence, messages.length + 1);
      messages.push(message);
    }
    turns.push(...page.turns);
    if (page.nextAfterSequence === null) break;
    assert(page.nextAfterSequence > afterSequence && page.nextAfterSequence === messages.length);
    afterSequence = page.nextAfterSequence;
  } while (afterSequence < session.messageCount);
  assert.equal(messages.length, session.messageCount);
  assert(turns.length > 0 && messages.length === turns.length * 2, "incomplete conversation");
  return { session, messages, turns };
}

export function measureTurn(walk, turn, request, reply) {
  const attempts = walk.runs.flatMap((run) =>
    run.steps.filter((step) => step.kind === "model_attempt"),
  );
  const called = attempts.some((step) => step.status === "succeeded");
  // A pre-call budget refusal commits a reply, but the failed run has no turn number.
  const answering = walk.runs.find(
    (run) =>
      run.inputMessageId === request.messageId &&
      (called
        ? run.turn === turn.turn && run.status === "completed"
        : run.turn === null &&
          run.status === "failed" &&
          run.outcomeCode === "cost_budget_exhausted"),
  );
  if (!answering) {
    throw new UnansweredTurn(walk.runs.findLast((run) => run.inputMessageId === request.messageId));
  }
  assert(answering.sessionId === turn.sessionId && answering.actorId === "beacon.pilot");
  assert.equal(answering.model, turn.model);
  if (!called) {
    assert.equal(reply.command, undefined);
    assert.equal(attempts.length, 1);
    const [refusal] = attempts;
    assert(answering.steps.includes(refusal));
    assert.equal(refusal.status, "failed");
    assert.equal(refusal.outcomeCode, "cost_budget_exhausted");
    assert.equal(refusal.inputTokens, null);
    assert.equal(refusal.outputTokens, null);
    assert.equal(refusal.costMicrousd, null);
    return { answering, cost: 0, called };
  }
  assert(
    answering.steps.some(
      (step) =>
        step.kind === "model_attempt" && step.status === "succeeded" && step.model === turn.model,
    ),
  );
  let cost = 0;
  for (const attempt of attempts) {
    assert(Number.isSafeInteger(attempt.costMicrousd) && attempt.costMicrousd >= 0);
    cost += attempt.costMicrousd;
  }
  return { answering, cost, called };
}

function checkCompletedAt({ completedAt }) {
  assert(typeof completedAt === "string");
  assert.match(completedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u);
  assert.equal(new Date(completedAt).toISOString().slice(0, 19), completedAt.slice(0, 19));
}

export async function recordPilot({ post, sessionId, deploy, out }) {
  checkCompletedAt(deploy);
  const { completedAt } = deploy;
  const transcript = await readTranscript(post, sessionId);
  assert(
    Date.parse(transcript.session.createdAt) >= Date.parse(completedAt),
    "session predates deploy",
  );
  const walks = [];
  const why = [];
  let costMicrousd = 0;
  for (const [index, turn] of transcript.turns.entries()) {
    assert.equal(turn.sessionId, sessionId);
    assert.equal(turn.turn, index + 1);
    assert.equal(turn.inputSequence, 2 * index + 1);
    assert.equal(turn.outputSequence, 2 * index + 2);
    assert.notEqual(turn.model, "scripted-fixture-v1");
    const entry = { sessionId, turn: turn.turn };
    const walk = await post("runs/inspect", entry);
    assert.deepEqual(walk.entry, entry);
    const steps = walk.runs.flatMap((run) => run.steps);
    const request = transcript.messages[turn.inputSequence - 1];
    const reply = transcript.messages[turn.outputSequence - 1];
    try {
      costMicrousd += measureTurn(walk, turn, request, reply).cost;
    } catch (error) {
      throw await withModelCall(post, error);
    }
    walks.push(walk);
    const { command } = reply;
    const commits = steps.filter(
      (step) => step.kind === "world_command_proposal" && step.status === "succeeded",
    );
    assert.equal(commits.length, command?.status === "committed" ? 1 : 0);
    if (command?.status === "committed") {
      const { commandId } = command;
      assert(commandId && commits[0].commandId === commandId);
      const explanation = await post("why", { commandId });
      assert.equal(explanation.commandId, commandId);
      assert.equal(explanation.receiptStatus, "committed");
      why.push(explanation);
    }
  }
  const record = {
    version: 1,
    environment: "staging",
    candidate: deploy.commit,
    deploy: { commit: deploy.commit, runId: deploy.runId, completedAt },
    transcript,
    walks,
    why,
    costMicrousd,
  };
  await writeFile(out, `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 });
  return record;
}

export async function stagingPilot({ credential, deploy, transport = fetch }) {
  checkCompletedAt(deploy);
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const { readWorld, readWorldEnvironment } = await import("../world/repository.mjs");
  const { worldScope } = await import("../../apps/runtime/local/world-pack.ts");
  const world = await readWorld(fileURLToPath(new URL("../../worlds/fixture", import.meta.url)));
  assert.equal(deploy.commit, world.clockgroveCommit);
  assert(typeof deploy.runId === "string" && /^[1-9]\d*$/u.test(deploy.runId));
  const { config } = await readWorldEnvironment(world, "staging");
  const scope = await worldScope(world.directory);
  const origin = `https://${config.domains.runtime}`;
  const send = (url, init) =>
    transport(url, {
      ...init,
      redirect: "error",
      // Keep the recorder's 30-second deadline for each Talk and export request.
      signal: AbortSignal.timeout(30_000),
    });
  const post = async (route, fields) => {
    const response = await send(new URL(`/v1/runtime/${route}`, origin), {
      method: "POST",
      headers: {
        authorization: `Bearer ${await credential()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ version: 1, ...scope, ...fields }),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => undefined);
      throw new StagingRefusal(route, response.status, body?.error);
    }
    return response.json();
  };
  return { origin, scope, send, post };
}

async function main() {
  const { values } = parseArgs({
    options: { session: { type: "string" }, out: { type: "string" } },
  });
  const token = process.env.CLOCKGROVE_STAGING_OWNER_TOKEN;
  assert(token && values.session && values.out);
  const deploy = JSON.parse(process.env.CLOCKGROVE_STAGING_DEPLOY);
  const { post } = await stagingPilot({ credential: async () => token, deploy });
  await recordPilot({ post, sessionId: values.session, deploy, out: values.out });
}

if (import.meta.main) {
  try {
    await main();
  } catch {
    // A failed assertion can contain the private transcript.
    console.error(
      "Pilot export failed. Check the staging deploy, owner access, session and output path.",
    );
    process.exitCode = 1;
  }
}
