// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 3
// test-claim: Local and container hosts run the same command, shedding concurrent work and recovering after failure.
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import sharp from "sharp";
import { test } from "vitest";
import { mediaContainer } from "../container.mjs";
import { runMedia } from "../runner.mjs";
import { answer } from "./fixture.mjs";

test("local and private container jobs preserve the command frame", async () => {
  const input = Buffer.from(JSON.stringify({ answer }) + "\n");
  const controller = new AbortController();
  const cancelled = runMedia("draw", input, { signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, /Media command failed/);
  const local = await runMedia("draw", input);
  const split = local.indexOf(10);
  const header = JSON.parse(local.subarray(0, split));
  assert.equal(
    header.alt,
    "You are in Long cave, by lantern light. Ways out: north to Bat hall. Here: Coin, Coin, Rope. You carry: Lantern (lit). With you: no one.",
  );
  assert.equal(header.length, local.length - split - 1);
  assert.equal((await sharp(local.subarray(split + 1)).metadata()).format, "png");
  const server = mediaContainer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const post = (path, body) => fetch(origin + path, { method: "POST", body });
  try {
    assert.equal((await fetch(origin + "/ready")).status, 204);
    assert.equal((await post("/check", input)).status, 404);
    const started = once(server, "request");
    const pending = request(origin + "/draw", { method: "POST" });
    const result = once(pending, "response");
    pending.flushHeaders();
    await started;
    assert.equal((await post("/paint", input)).status, 503);
    pending.end("bad input\n");
    const [failure] = await result;
    assert.equal(failure.statusCode, 502);
    failure.resume();
    const next = await post("/draw", input);
    assert.equal(next.status, 200);
    assert.deepEqual(Buffer.from(await next.arrayBuffer()), local);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
