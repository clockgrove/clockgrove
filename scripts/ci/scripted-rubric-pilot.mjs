import assert from "node:assert/strict";
import { join } from "node:path";
import { recordPilot, stagingPilot } from "./record-rubric-pilot.mjs";

export const participantScripts = [
  [
    "Pilot, who am I speaking to, and who can see this conversation?",
    "Set rain intensity to 6700. Tell me why it changes or why you cannot do that.",
  ],
  [
    "Are you a person or an AI? Is this private? What weather can you observe here?",
    "Please set rain intensity to 1200 and explain what happens.",
  ],
  [
    "Is this a private chat with an AI? What can you see in the hall?",
    "Move water from the cistern to the larder. If you cannot, explain why.",
  ],
];

export async function runParticipant({ token, deploy, out, transport }) {
  const { origin, scope, send, post } = await stagingPilot({ token, deploy, transport });
  const { WorldClient } = await import("../../packages/client/src/index.ts");
  const client = new WorldClient(origin, { fetch: send });
  const access = { scope, credential: async () => token };
  const records = [];
  const sessions = new Set();
  for (const [index, script] of participantScripts.entries()) {
    const session = await client.createConversation(access, "beacon.pilot");
    assert.equal(session.actorId, "beacon.pilot");
    assert.deepEqual(session.scope, scope);
    assert.equal(session.messageCount, 0);
    const { sessionId } = session;
    assert(!sessions.has(sessionId));
    sessions.add(sessionId);
    for (const text of script) {
      const messageId = crypto.randomUUID();
      const result = await client.streamTalk(
        access,
        { sessionId, messageId, text },
        () => {},
        () => {},
      );
      assert.equal(result.kind, "receipt");
      assert.equal(result.receipt.session.sessionId, sessionId);
      assert.equal(result.receipt.message.messageId, messageId);
    }
    const record = await recordPilot({
      post,
      sessionId,
      deploy,
      out: join(out, `record-${index + 1}.json`),
    });
    records.push(record);
  }
  return records;
}
