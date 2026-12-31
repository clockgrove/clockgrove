// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 3
// test-claim: A separate checking host streams to the real command before EOF and recovers from bad frames.
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { PassThrough, Readable } from "node:stream";
import { test } from "vitest";
import { checkContainer } from "../container.mjs";
import { FrameTooLarge, frameLimit, runCheck } from "../runner.mjs";

test("the upload host streams only checks and releases its slot after failure", async () => {
  const server = checkContainer({});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(origin + path, { method: "POST", body });
  const pending = request(`${origin}/check`, { method: "POST" });
  try {
    assert.equal((await fetch(`${origin}/ready`)).status, 204);
    for (const job of ["draw", "paint", "sound"]) {
      assert.equal((await post(`/${job}`, "ignored")).status, 404);
    }
    const started = once(server, "request");
    const result = once(pending, "response");
    pending.write("invalid");
    await started;
    assert.equal((await post("/check", "busy")).status, 503);
    // A buffered host cannot answer this malformed header before end-of-input.
    pending.write("\n");
    const [failure] = await result;
    assert.equal(failure.statusCode, 502);
    failure.resume();
    pending.end();

    const header = {
      kind: "sound",
      mode: "invited",
      keep: "file",
      filters: { violence: true, hate: true, words: null },
      limitMicrousd: 0,
    };
    const next = await post("/check", `${JSON.stringify(header)}\nprivate invalid recording`);
    assert.equal(next.status, 200);
    assert.deepEqual(await next.json(), {
      error: "media-refused",
      category: "unsupported-type",
      reason: "This kind of file can't be sent here. Send a photo or a voice recording instead.",
      calls: 0,
      spentMicrousd: 0,
    });
  } finally {
    pending.destroy();
    server.closeAllConnections();
    server.close();
  }
});

test("the local check stream bounds the complete frame across chunks", async () => {
  const input = Readable.from([Buffer.from("{}\n"), Buffer.alloc(frameLimit)]);
  await assert.rejects(runCheck(input, {}, new AbortController().signal), FrameTooLarge);
});

test("cancelling a local check stops reading an unfinished upload", async () => {
  const input = new PassThrough();
  const controller = new AbortController();
  const running = runCheck(input, {}, controller.signal);
  input.write("{}\n");
  controller.abort();
  await assert.rejects(running, /Media command failed/);
  assert.equal(input.destroyed, true);
});
