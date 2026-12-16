import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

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
  assert(
    answering && answering.sessionId === turn.sessionId && answering.actorId === "beacon.pilot",
  );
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

export async function recordPilot({ post, sessionId, deploy, out }) {
  const { completedAt } = deploy;
  assert(typeof completedAt === "string");
  assert.match(completedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u);
  assert.equal(new Date(completedAt).toISOString().slice(0, 19), completedAt.slice(0, 19));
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
    costMicrousd += measureTurn(walk, turn, request, reply).cost;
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
}

async function main() {
  const { values } = parseArgs({
    options: { session: { type: "string" }, out: { type: "string" } },
  });
  const token = process.env.CLOCKGROVE_STAGING_OWNER_TOKEN;
  assert(token && values.session && values.out);
  const deploy = JSON.parse(process.env.CLOCKGROVE_STAGING_DEPLOY);
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const { readWorld, readWorldEnvironment } = await import("../world/repository.mjs");
  const { worldScope } = await import("../../apps/runtime/local/world-pack.ts");
  const world = await readWorld(fileURLToPath(new URL("../../worlds/fixture", import.meta.url)));
  assert.equal(deploy.commit, world.clockgroveCommit);
  assert(typeof deploy.runId === "string" && /^[1-9]\d*$/u.test(deploy.runId));
  const { config } = await readWorldEnvironment(world, "staging");
  const scope = await worldScope(world.directory);
  const post = async (route, fields) => {
    const response = await fetch(`https://${config.domains.runtime}/v1/runtime/${route}`, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ version: 1, ...scope, ...fields }),
      // Bound each interactive read to 30 seconds so a stalled endpoint stops the export.
      signal: AbortSignal.timeout(30_000),
    });
    assert(response.ok, `${route} failed`);
    return response.json();
  };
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
