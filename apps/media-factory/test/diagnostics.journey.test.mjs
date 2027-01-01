// test-tier: 1
// test-seconds: 15
// test-claim: The media executable reports safe paths and failure categories while keeping its answer frames.
// test-reason: Each input starts the executable with isolated environment and stderr.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { ambience, command, file, files, ink } from "./fixture.mjs";

const marker = randomUUID();
const check = {
  kind: "sound",
  mode: "open",
  keep: "words",
  filters: { hate: false, violence: false, words: null },
  judge: { model: "recorded", input: 1, output: 2 },
  transcribe: "deepgram/nova-3",
  billing: { kind: "duration", microusdPerMinute: 1000 },
  limitMicrousd: 3000,
};
const line = {
  kind: "line",
  words: "player-words",
  voice: "luna",
  making: {
    painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 300000 },
    reader: { maxMicrousd: 30000 },
    sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 20000 },
    speech: { maxMicrousd: 5000 },
    check: { maxMicrousd: 20000 },
  },
  limitMicrousd: 360000,
};

function invoke(job, header, status = 503, response = {}, failWrite = false) {
  // Exercise the actual SDK and command. Replace only HTTP, including on unexpected requests.
  const transport = `
    globalThis.fetch = async () => Response.json(JSON.parse(process.env.TEST_BODY), {status:Number(process.env.TEST_STATUS)});
    if (process.env.TEST_WRITE === "fail") process.stdout.write = () => {
    class OutputError extends Error {}
    const error = new OutputError("private-message");
    error.name = "private-name";
    throw error;
  }`;
  const result = spawnSync(command, [job], {
    input: Buffer.concat([
      Buffer.from((typeof header === "string" ? header : JSON.stringify(header)) + "\n"),
      job === "check" ? file("voice-memo.m4a") : Buffer.alloc(0),
    ]),
    env: {
      PATH: process.env.PATH,
      AI_GATEWAY_API_KEY: marker,
      TEST_BODY: JSON.stringify(response),
      TEST_STATUS: String(status),
      TEST_WRITE: failWrite ? "fail" : "pass",
      NODE_OPTIONS:
        "--import=data:text/javascript;base64," + Buffer.from(transport).toString("base64"),
    },
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return { status: result.status, stderr: result.stderr, stdout: result.stdout };
}

test("author faults identify the failing field", () => {
  const { new: omitted, ...pieces } = ink.pieces;
  for (const [job, body, message] of [
    ["draw", "not-json", "header: expected UTF-8 JSON"],
    ["draw", { look: { ...ink, pieces }, files }, "look.json pieces.new: is missing"],
    ["sound", { ...ambience, set: { wind: null } }, "set.json entry[0]: must name a file"],
    [
      "draw",
      { look: ink, files: { ...files, [omitted]: null } },
      "look.json pieces.new: cannot read picture file",
    ],
    [
      "check",
      { ...check, billing: { ...check.billing, kind: "tokens" } },
      "billing requires duration billing",
    ],
  ]) {
    expect(invoke(job, body)).toEqual({ status: 1, stdout: "", stderr: message + "\n" });
  }
  const recorded = JSON.parse(file("recorded-http.json"));
  const mismatch = invoke("check", check, 200, { ...recorded.deepgram, durationInSeconds: -1 });
  expect(mismatch.stderr).toBe("billing: transcription usage does not fit duration billing\n");
  expect(mismatch.status).toBe(0);
  expect(JSON.parse(mismatch.stdout).category).toBe("check-failed");
});

test("provider step and kind survive a failed submission", () => {
  for (const [status, kind] of [
    [403, "refused"],
    [503, "unavailable"],
    [504, "timed out"],
  ]) {
    const result = invoke("sound", line, status);
    expect(result.stderr).toBe(`clockgrove-media: speech provider ${kind}\n`);
    expect(result.status).toBe(0);
  }
  expect(invoke("check", check, 403, { error: { message: "private-answer" } }).stderr).toBe(
    "clockgrove-media: transcribe provider refused\n",
  );
});

test("private text stays out of errors and failed answers", () => {
  const markers = [marker, "private-prompt", "player-words", "file-content", "provider-answer"];
  const payload = markers.join(" ");
  const failed = invoke(
    "sound",
    { ...line, look: { ...ink, style: "private-prompt" }, files },
    403,
    { error: { message: payload } },
  );
  expect(failed.stderr).toBe("clockgrove-media: speech provider refused\n");
  for (const result of [
    failed,
    invoke("draw", payload),
    invoke("draw", { look: { ...ink, [payload]: payload } }),
    invoke("draw", {
      look: ink,
      files: { ...files, [ink.pieces.new]: Buffer.from(payload).toString("base64") },
    }),
  ]) {
    for (const value of markers) expect(result.stderr + result.stdout).not.toContain(value);
  }
});

test("unknown error reports the job and class alone", () => {
  expect(invoke("draw", {}, 503, {}, true)).toEqual({
    status: 1,
    stdout: "",
    stderr: "clockgrove-media: draw failed (OutputError)\n",
  });
});

test("unchanged frames and exit codes for errors and refusals", () => {
  expect(invoke("draw", "not-json")).toMatchObject({ status: 1, stdout: "" });
  expect(invoke("draw", {})).toEqual({ status: 0, stdout: '{"error":"invalid"}\n', stderr: "" });
  expect(invoke("sound", line, 403)).toMatchObject({
    status: 0,
    stdout: '{"error":"provider","calls":1,"providerRefusal":"key","spentMicrousd":0}\n',
  });
});
