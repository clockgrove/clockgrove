import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { onTestFinished } from "vitest";
import { gatewayTranscriber } from "../apps/media-factory/src/adapters/transcription.ts";
import recorded from "../apps/media-factory/test/fixtures/recorded-http.json" with { type: "json" };
import { standInMedia } from "../apps/runtime/test/player-media-stand-in.ts";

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
  const track = await gatewayTranscriber({
    apiKey: "recorded",
    model: "deepgram/nova-3",
    billing: { kind: "duration", microusdPerMinute: 0 },
    fetch: async () => Response.json(recorded.deepgram),
  }).transcribe(new Uint8Array([1]), { signal: new AbortController().signal });
  const uploads = standInMedia((kind) => (kind === "sound" ? track.text : "A harbour wall."));
  uploads.state.times = track.times;
  return { uploads, server, secret, client, stop, requests };
}
