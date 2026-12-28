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
    // Replay the gateway response before the desk screens and signs the transcript.
    transcriber: gatewayTranscriber({
      apiKey: "recorded",
      model: "deepgram/nova-3",
      billing: { kind: "duration", microusdPerMinute: 0 },
      fetch: async () =>
        Response.json({
          text: "Red lantern. Yellow cat.",
          durationInSeconds: 8.1,
          segments: [
            { text: "Red lantern.", startSecond: 1, endSecond: 2 },
            { text: "Yellow cat.", startSecond: 6.1, endSecond: 8.1 },
          ],
        }),
    }),
    tellWorld: async () => false,
  });
  onTestFinished(() => desk.close());
  return { desk, server, secret, client, stop, requests };
}
