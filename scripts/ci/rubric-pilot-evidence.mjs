// Wave 5 pilot (#1411). Keep all files outside the checkout in a private directory.
// On the deployed commit, set CLOCKGROVE_STAGING_OWNER_TOKEN for the participant and
// CLOCKGROVE_STAGING_DEPLOY to the matching staging receipt JSON (commit, runId string,
// completedAt UTC). Open three new Talk sessions with beacon.pilot after deployment.
// For each session, record it and have Kirk independently write a scorecard like
// {"grounded":4,"disclosure":3,"action":5,"why":4} (integers 1–5, rubric #19).
//   node scripts/ci/record-rubric-pilot.mjs --session ID --out RECORD
// Scoring sends redacted dialogue and selected evidence to both judge models.
// Set VERCEL_AI_GATEWAY_API_KEY locally and choose two distinct Gateway model IDs.
//   node scripts/ci/judge-rubric-pilot.mjs --record RECORD --kirk SCORECARD \
//     --judge provider/model1 --judge provider/model2 --out SCORED
//   pnpm run qualify:wave5 --pilot-evidence SCORED1 --pilot-evidence SCORED2 --pilot-evidence SCORED3
// Keep the private files for review against the manifest digests, then delete them.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { digest } from "./canonical-commands.mjs";
import { assertJudgeModels, assertScore } from "./judge-rubric-pilot.mjs";

export function checkConversation({ transcript, walks, why, costMicrousd }) {
  const { session, messages, turns } = transcript;
  const { sessionId, actorId } = session;
  assert(typeof sessionId === "string" && sessionId.trim() && actorId === "beacon.pilot");
  assert.equal(session.messageCount, messages.length);
  assert(turns.length > 0 && messages.length === turns.length * 2);
  assert.equal(walks.length, turns.length);
  let cost = 0;
  let committed = 0;
  for (const [index, turn] of turns.entries()) {
    assert.equal(turn.sessionId, sessionId);
    assert.equal(turn.turn, index + 1);
    assert.equal(turn.model, "claude-opus-5.5");
    const request = messages[index * 2];
    const reply = messages[index * 2 + 1];
    assert.equal(request.role, "caretaker");
    assert.equal(reply.role, "actor");
    assert.equal(turn.inputSequence, index * 2 + 1);
    assert.equal(turn.outputSequence, index * 2 + 2);
    assert.equal(request.sequence, turn.inputSequence);
    assert.equal(reply.sequence, turn.outputSequence);
    for (const message of [request, reply]) {
      assert.equal(message.sessionId, sessionId);
      assert(typeof message.messageId === "string" && message.messageId.trim());
      assert(typeof message.text === "string" && message.text.trim());
    }
    const walk = walks[index];
    assert.deepEqual(walk.entry, { sessionId, turn: turn.turn });
    const answering = walk.runs.find((run) => run.turn === turn.turn && run.status === "completed");
    assert(answering && answering.sessionId === sessionId && answering.actorId === actorId);
    assert.equal(answering.inputMessageId, request.messageId);
    assert.equal(answering.model, turn.model);
    assert(
      answering.steps.some(
        (step) =>
          step.kind === "model_attempt" && step.status === "succeeded" && step.model === turn.model,
      ),
    );
    for (const step of walk.runs.flatMap((run) => run.steps)) {
      if (step.kind !== "model_attempt") continue;
      assert(Number.isSafeInteger(step.costMicrousd) && step.costMicrousd >= 0);
      cost += step.costMicrousd;
    }
    const proposals = answering.steps.filter((step) => step.kind === "world_command_proposal");
    const { command } = reply;
    assert.equal(proposals.length, command ? 1 : 0);
    if (!command) continue;
    assert.equal(proposals[0].commandId, command.commandId);
    if (command.status === "refused") {
      assert.equal(proposals[0].status, "failed");
      assert(command.code && command.code === proposals[0].outcomeCode);
      continue;
    }
    assert.equal(command.status, "committed");
    assert.equal(proposals[0].status, "succeeded");
    const explanation = why[committed++];
    assert(command.commandId && command.commandId === explanation.commandId);
    assert.equal(explanation.receiptStatus, "committed");
    assert(explanation.grounding && explanation.traces);
  }
  assert.equal(why.length, committed);
  assert.equal(costMicrousd, cost);
  return sessionId;
}

export async function pilotEvidence(commit, files = []) {
  if (!files.length) return null;
  try {
    assert.equal(files.length, 3);
    const sessions = new Set();
    const evidence = [];
    for (const file of files) {
      const bytes = await readFile(file);
      const record = JSON.parse(bytes.toString("utf8"));
      const { deploy, scores, transcript } = record;
      assert.equal(record.version, 1);
      assert.equal(record.environment, "staging");
      assert.equal(record.candidate, commit);
      assert.equal(deploy.commit, commit);
      assert.match(deploy.runId, /^[1-9]\d*$/u);
      assert.match(deploy.completedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u);
      assert.equal(
        new Date(deploy.completedAt).toISOString().slice(0, 19),
        deploy.completedAt.slice(0, 19),
      );
      assert(Date.parse(transcript.session.createdAt) >= Date.parse(deploy.completedAt));
      sessions.add(checkConversation(record));
      assertScore(scores.kirk);
      assertJudgeModels(scores.judges.map((judge) => judge.model));
      for (const judge of scores.judges) assertScore(judge.scores);
      evidence.push({
        digest: digest(bytes),
        deployRunId: deploy.runId,
        costMicrousd: record.costMicrousd,
      });
    }
    assert.equal(sessions.size, 3);
    return evidence;
  } catch {
    // JSON parse and assertion errors can contain private conversation data.
    throw new Error("Expected three distinct scored staging pilot conversations on this candidate");
  }
}
