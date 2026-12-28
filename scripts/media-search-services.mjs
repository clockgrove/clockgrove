import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { onTestFinished } from "vitest";
import { startDesk } from "../apps/media-desk/test/recorded.ts";
import { gatewayTranscriber } from "../apps/media-factory/src/adapters/transcription.ts";

const bin = process.env.PATH.split(path.delimiter)
  .map((p) => path.join(p, "gidx"))
  .find(existsSync);
const sdk = pathToFileURL(path.join(path.dirname(realpathSync(bin)), "index.js"));
const { startServer, ScriptedEmbedder, createKey, GroveIndexClient } = await import(
  /* @vite-ignore */ sdk.href
);

export async function services() {
  const dir = mkdtempSync(path.join(tmpdir(), "media-index-"));
  const { entry, secret } = createKey({ label: "proof", scope: "write" });
  const requests = [];
  const server = await startServer({
    keys: [entry],
    store: { dir },
    fields: { room: "strings", thing: "string" },
    embedder: new ScriptedEmbedder(),
    port: 0,
    log: (line) => {
      const { event, operation, status } = JSON.parse(line);
      if (event === "request") requests.push({ operation, status });
    },
  });
  let closed = false;
  const stop = async () => {
    if (!closed) {
      closed = true;
      await server.close();
    }
  };
  onTestFinished(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const client = new GroveIndexClient({ url: server.url, key: secret });
  const free = { maxCostMicrousd: () => 0 };
  const desk = await startDesk("clear", {
    describer: { ...free, describe: async () => ({ text: "A harbour wall.", costMicrousd: 0 }) },
    // What the gateway answered for a spoken "Red lantern. Yellow cat." with 5 s of silence between,
    // recorded on 2026-12-28 without its routing and cost metadata.
    transcriber: gatewayTranscriber({
      apiKey: "recorded",
      model: "deepgram/nova-3",
      billing: { kind: "duration", microusdPerMinute: 0 },
      fetch: async () =>
        Response.json({
          text: "red lantern yellow cat",
          segments: [
            { text: "red", startSecond: 0.16, endSecond: 0.79999995 },
            { text: "lantern", startSecond: 0.79999995, endSecond: 1.76 },
            { text: "yellow", startSecond: 7.3599997, endSecond: 7.9199996 },
            { text: "cat", startSecond: 7.9199996, endSecond: 8.4 },
          ],
          language: "en",
          durationInSeconds: 8.68,
          warnings: [],
        }),
    }),
    tellWorld: async () => false,
  });
  onTestFinished(() => desk.close());
  return { desk, server, secret, client, stop, requests };
}
