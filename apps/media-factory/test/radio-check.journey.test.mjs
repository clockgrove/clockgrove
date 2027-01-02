// test-tier: 1
// test-seconds: 13
// test-claim: Radio pays for one checked replacement per refused line and times only the accepted recordings.
// test-reason: Sound processes use the shipped routes, real speech check and mixer with recorded gateway replies.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { checkSpeech } from "@clockgrove/assetgrove-make";
import { test, vi } from "vitest";
import { deployedFactory } from "../../../infra/media-factory.ts";
import { ambience, answer, command } from "./fixture.mjs";
import { tone } from "./radio-fixtures.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const routes = JSON.parse(read("../docs/commands.md").match(/^routes='(.+)'$/mu)[1]);
const wall = "The wall is fieldstone.";
const next = "A lantern shines.";
const pass = { heard: "The wall is field stone.", right: true, why: "" };
const mismatch = { heard: "The wall is limestone.", right: false, why: "limestone for fieldstone" };
const unclear = { heard: "[unclear]", right: null, why: "" };

async function heard(comparisons, durations, options = {}, description = wall) {
  const task = promisify(execFile)(command, ["sound"], {
    encoding: "buffer",
    env: {
      PATH: process.env.PATH,
      NODE_OPTIONS: "--import=" + new URL("preload.mjs", import.meta.url).href,
      AI_GATEWAY_API_KEY: randomUUID(),
      COMPARISONS: JSON.stringify({ [wall]: comparisons }),
      DURATIONS: JSON.stringify(durations),
    },
  });
  task.child.stdin.end(
    JSON.stringify({
      ...ambience,
      ...routes,
      ...options,
      kind: "play",
      answer: { ...answer, look: { ...answer.look, description }, observation: next },
    }) + "\n",
  );
  const { stdout, stderr } = await task;
  const end = stdout.indexOf(10);
  assert.ok(end > 0);
  const calls = (kind) =>
    stderr
      .toString()
      .split("\n")
      .filter((line) => line.startsWith(kind + " "))
      .map((line) => JSON.parse(line.slice(kind.length + 1)));
  return {
    meta: JSON.parse(stdout.subarray(0, end)),
    audio: stdout.subarray(end + 1),
    voices: calls("VOICE"),
    checks: calls("CHECK"),
  };
}

test("shipped routes send the audio check and cover January 2027 speech and reservations", async () => {
  const { making, limitMicrousd } = routes;
  const settings = JSON.parse(
    read("../../../docs/protocols/settings.md").match(
      /```json\s*(\{\s*"maxInstances"[^\x60]+)\s*```/u,
    )[1],
  ).paid;
  assert.deepEqual(settings.making, making);
  assert.equal(settings.limitMicrousd, limitMicrousd);
  assert.equal(making.check.maxMicrousd, 20000);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2027, 0, 1));
  try {
    const result = await checkSpeech(
      { wav: tone(30, 440), script: "石".repeat(300) },
      {
        signal: new AbortController().signal,
        capUsd: making.check.maxMicrousd / 1e6,
        now: () => new Date(Date.now()),
        provider: async () => ({ requestId: "price", costUsd: 0, text: JSON.stringify(pass) }),
      },
    );
    assert.ok(result.ok);
    const check = Math.round(result.provenance.route.maxCostUsd * 1e6);
    // The package counts the two quotes around the 900 script bytes.
    assert.equal(check, 18921);
    // #3228 prices per second and per input token, allowing one token per UTF-8 byte.
    const line = (30 * 4500) / 10 + 300 * 3;
    const speech = making.speech.maxMicrousd;
    assert.ok(speech >= line);
    // A lost bill and a painting must still leave room to reserve another job.
    assert.ok(2 * limitMicrousd + making.painter.maxMicrousd <= settings.allowanceMicrousd);
    assert.ok(limitMicrousd >= 16 * (speech + check) + speech + making.check.maxMicrousd);
  } finally {
    clock.mockRestore();
  }
  // The former 360,000 job at 5,000 per line could start a 72-line play.
  const long = await heard([], Array(72).fill(0.25), {}, "a".repeat(71 * 300));
  assert.equal(long.meta.sent, true);
  assert.equal(long.voices.length, 72);
  assert.equal(long.checks.length, 72);
  const accepted = await heard([pass], []);
  assert.equal(accepted.meta.sent, true);
  assert.deepEqual(accepted.meta.words, [wall, next]);
  assert.ok(accepted.audio.length > 0);
  assert.deepEqual(accepted.checks, [
    [wall, "audio/wav", 32044],
    [next, "audio/wav", 32044],
  ]);
});

test("deployed sound and speech routes play without a painter or reader", async () => {
  const { sound, speech, check } = routes.making;
  const paid = {
    making: { sound, speech, check },
    limitMicrousd: routes.limitMicrousd,
    allowanceMicrousd: routes.limitMicrousd,
  };
  const settings = deployedFactory.parse({ maxInstances: 1, paid });
  for (const part of ["reader", "painter"]) {
    assert.equal(
      deployedFactory.safeParse({
        maxInstances: 1,
        paid: { ...paid, making: { ...paid.making, [part]: routes.making[part] } },
      }).success,
      false,
    );
  }
  const play = await heard([pass], [], { making: settings.paid.making });
  assert.equal(play.meta.sent, true);
  assert.deepEqual(play.voices, [wall, next]);
  assert.deepEqual(
    play.checks.map(([words]) => words),
    [wall, next],
  );
  assert.ok(play.audio.length > 0);
});

test("only the refused line is spoken and checked again, shifting the next line both ways", async () => {
  for (const [first, before, after] of [
    [mismatch, 1, 2],
    [unclear, 2, 1],
  ]) {
    const { meta, voices, checks } = await heard([first, pass], [before, 1, after]);
    assert.equal(meta.sent, true);
    assert.equal(meta.spentMicrousd, 3600);
    assert.deepEqual(voices, [wall, next, wall]);
    assert.deepEqual(checks, [
      [wall, "audio/wav", before * 32000 + 44],
      [next, "audio/wav", 32044],
      [wall, "audio/wav", after * 32000 + 44],
    ]);
    assert.deepEqual(
      meta.transcript
        .filter((line) => line.words)
        .map(({ words, start, end }) => [words, start, end]),
      [
        [wall, 0.3, after + 0.3],
        [next, after + 0.3, after + 1.3],
      ],
    );
  }
});

test("a second refusal bills both attempts and sends no clip", async () => {
  const refused = await heard([mismatch, unclear], []);
  assert.equal(refused.meta.sent, false);
  assert.equal(refused.meta.why, "check");
  assert.equal(refused.meta.spentMicrousd, 3600);
  assert.equal(refused.audio.length, 0);
  assert.equal(refused.checks.length, 3);
});

test("a job one micro-dollar short of the full retry spends nothing further", async () => {
  const refused = await heard([unclear, pass], [], {
    making: { ...routes.making, speech: { maxMicrousd: 20000 } },
    limitMicrousd: 42399,
  });
  assert.equal(refused.meta.why, "budget");
  assert.equal(refused.meta.spentMicrousd, 2400);
  assert.deepEqual(refused.voices, [wall, next]);
  assert.equal(refused.checks.length, 2);
  assert.equal(refused.audio.length, 0);
});
