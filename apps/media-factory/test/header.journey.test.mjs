// test-tier: 0
// test-seconds: 0.5
// test-claim: EOF before the JSON header's newline fails the command without emitting an answer.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "vitest";
import { command } from "./fixture.mjs";

test("an unterminated header fails without an answer", () => {
  const result = spawnSync(command, ["draw"], {
    input: "{}",
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim(), "header");
});
