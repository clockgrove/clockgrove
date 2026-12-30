// test-tier: 1
// test-reason: Its suite setup starts an installed package
// test-seconds: 0.1
// test-claim: The record of play by hand reads the response to its own call from an event stream, whatever else the stream carries.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

it("keeps a call whose answer comes in several data lines after another event", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "hand-record-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const { handRecord } = await import(new URL("../src/hand-record.mjs", import.meta.url).href);
  const file = join(cwd, "hand.json");
  const keep = handRecord(file, { id: "tower", version: "1.0.0" });
  const text = JSON.stringify({ token: "secret-words", look: { place: { name: "Hall" } } });
  const response = { jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text }] } };
  const progress = { jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } };
  const data = (value: object) =>
    `${JSON.stringify(value, null, 1)
      .split("\n")
      .map((line) => `data: ${line}`)
      .join("\n")}\n\n`;
  keep({
    request: JSON.stringify({ id: 7, method: "tools/call", params: { name: "play_start" } }),
    answer: `: open\n\nevent: message\n${data(progress)}event: message\n${data(response)}`,
  });
  const { calls } = JSON.parse(await readFile(file, "utf8"));
  expect(calls).toMatchObject([
    {
      name: "play_start",
      player: 1,
      answer: { token: "hidden", look: { place: { name: "Hall" } } },
    },
  ]);
});
