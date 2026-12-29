// test-tier: 1
// test-seconds: 4.5
// test-claim: Radio sends a split compound word but refuses a substituted word.
// test-reason: Two sound processes run the speech check and the accepted play mixes audio.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { test } from "vitest";
import { ambience, answer, command } from "./fixture.mjs";

const play = {
  ...ambience,
  kind: "play",
  answer: { ...answer, look: { ...answer.look, description: "The wall is fieldstone." } },
  limitMicrousd: 360000,
  making: {
    painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 300000 },
    reader: { maxMicrousd: 30000 },
    sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 20000 },
    speech: { maxMicrousd: 5000 },
    check: { maxMicrousd: 544 },
  },
};

async function heard(transcript) {
  const task = promisify(execFile)(command, ["sound"], {
    encoding: "buffer",
    env: {
      PATH: process.env.PATH,
      NODE_OPTIONS: "--import=" + new URL("preload.mjs", import.meta.url).href,
      AI_GATEWAY_API_KEY: randomUUID(),
      RECORDED_TRANSCRIPT: transcript,
    },
  });
  task.child.stdin.end(JSON.stringify(play) + "\n");
  const { stdout } = await task;
  const end = stdout.indexOf(10);
  assert.ok(end > 0);
  return { meta: JSON.parse(stdout.subarray(0, end)), audio: stdout.subarray(end + 1) };
}

test("radio sends field stone for fieldstone but refuses limestone", async () => {
  const refused = await heard("The wall is limestone.");
  assert.equal(refused.meta.sent, false);
  assert.equal(refused.meta.why, "check");
  assert.equal(refused.audio.length, 0);

  const accepted = await heard("The wall is field stone.");
  assert.equal(accepted.meta.sent, true);
  assert.deepEqual(accepted.meta.words, ["The wall is fieldstone."]);
  assert.ok(accepted.audio.length > 0);
});
