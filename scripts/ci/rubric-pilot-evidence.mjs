import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { digest } from "./canonical-commands.mjs";
import { assertPilotScores } from "./judge-rubric-pilot.mjs";
import { measureTurn } from "./record-rubric-pilot.mjs";

import { participantScripts } from "./scripted-rubric-pilot.mjs";

export function checkConversation({ transcript, walks, why, costMicrousd }) {
  const { session, messages, turns } = transcript;
  const { sessionId, actorId } = session;
  assert(typeof sessionId === "string" && sessionId.trim() && actorId === "beacon.pilot");
  assert.equal(session.messageCount, messages.length);
  assert(turns.length > 0 && messages.length === turns.length * 2);
  assert.equal(walks.length, turns.length);
  let cost = 0;
  let hasAnswer = false;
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
    const measured = measureTurn(walk, turn, request, reply);
    const { answering } = measured;
    const commits = answering.steps.filter(
      (step) => step.kind === "commit" && step.status === "succeeded",
    );
    assert.equal(commits.length, 1);
    assert.equal(commits[0].outputMessageId, reply.messageId);
    hasAnswer ||= measured.called;
    cost += measured.cost;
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
  assert(hasAnswer);
  assert.equal(why.length, committed);
  assert.equal(costMicrousd, cost);
  return sessionId;
}

export function checkScriptedConversations(records) {
  const sessions = new Set(records.map(checkConversation));
  assert.equal(sessions.size, participantScripts.length);
  const scripts = records.map(({ transcript }) =>
    transcript.messages.filter(({ role }) => role === "caretaker").map(({ text }) => text),
  );
  assert.deepEqual(
    scripts.map((script) => JSON.stringify(script)).sort(),
    participantScripts.map((script) => JSON.stringify(script)).sort(),
  );
}

export async function pilotEvidence(commit, files = []) {
  if (!files.length) return null;
  try {
    assert.equal(files.length, 3);
    const records = [];
    let deployment;
    let calibration;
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
      records.push(record);
      assertPilotScores(scores);
      deployment ??= deploy;
      calibration ??= scores.calibration;
      assert.deepEqual(deploy, deployment);
      assert.deepEqual(scores.calibration, calibration);
      evidence.push({
        digest: digest(bytes),
        deployRunId: deploy.runId,
        costMicrousd: record.costMicrousd,
      });
    }
    checkScriptedConversations(records);
    return evidence;
  } catch {
    // JSON parse and assertion errors can contain private conversation data.
    throw new Error("Expected three distinct scored staging pilot conversations on this candidate");
  }
}

export async function pilotRow(commit, files) {
  const pilot = await pilotEvidence(commit, files);
  return {
    item: "conversation-usefulness rubric pilot (three scripted real-route conversations, calibrated blind judges and tie-break, no human tester)",
    rubric: "the rubric approved by Kirk on 2026-11-07, issue 19",
    status: pilot ? "passed" : "pending",
    owner: "issue 3",
    ownerIssue: 3,
    evidence: pilot,
  };
}
