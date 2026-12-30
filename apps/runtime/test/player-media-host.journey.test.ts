// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 5
// test-claim: Only an upload starts the private checking host and the command receives data before EOF.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { expect, it } from "vitest";
// @ts-expect-error -- the container entrypoint runs directly in Node.
import { checkContainer } from "../../media-factory/container.mjs";
import { localCheck } from "../local/media.js";
import { localSpend } from "../local/spend.js";
import { MediaCheckDO, type RuntimeEnvironment } from "../src/cloudflare-entry.js";
import { checkUpload, type FactoryState } from "../src/media-container.js";

it("streams a player's file through a lazy check-only slot and the local runner", async () => {
  const server: Server = checkContainer({});
  const starts: unknown[] = [];
  // Stand in for Cloudflare's container lifecycle and TCP bridge only.
  const container: FactoryState["container"] = {
    running: false,
    start(options) {
      starts.push(options);
      this.running = true;
      server.listen(0, "127.0.0.1");
    },
    async setInactivityTimeout(ms) {
      expect(ms).toBe(300000);
      if (!server.listening) await once(server, "listening");
    },
    getTcpPort(port) {
      expect(port).toBe(8080);
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected listening port");
      return {
        fetch(url, init) {
          const options: RequestInit = { ...init, duplex: "half" };
          return fetch("http://127.0.0.1:" + address.port + new URL(url).pathname, options);
        },
      };
    },
    async destroy() {
      throw new Error("Unexpected restart");
    },
  };
  const recording = randomUUID();
  const judge = randomUUID();
  const slot = new MediaCheckDO({ container }, {
    OPENAI_API_KEY: recording,
    VERCEL_AI_GATEWAY_API_KEY: judge,
    WORLD_MEDIA: "private",
  } as RuntimeEnvironment);
  const policy = {
    kind: "sound",
    mode: "invited",
    keep: "file",
    filters: { violence: true, hate: true, words: null },
    limitMicrousd: 0,
  };
  const chunk = new TextEncoder().encode("private invalid recording");
  const controller = new AbortController();
  try {
    for (const path of ["/paint", "/sound", "/draw"]) {
      expect(
        (
          await slot.fetch(
            new Request("https://factory" + path, { method: "POST", body: "ignored" }),
          )
        ).status,
      ).toBe(404);
    }
    expect(starts).toEqual([]);
    const received = new Promise<Buffer>((resolve) => {
      server.on("request", (request) => {
        if (request.url !== "/check") return;
        let frame = Buffer.alloc(0);
        request.on("data", (bytes: Buffer) => {
          frame = Buffer.concat([frame, bytes]);
          if (frame.length >= JSON.stringify(policy).length + 1 + chunk.length) resolve(frame);
        });
      });
    });
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const writer = stream.writable.getWriter();
    const pending = checkUpload(slot, policy, stream.readable, controller.signal);
    await writer.write(chunk);
    expect(await received).toEqual(
      Buffer.concat([Buffer.from(JSON.stringify(policy) + "\n"), chunk]),
    );
    expect(starts).toEqual([
      {
        entrypoint: ["node", "/clockgrove/apps/media-factory/container.mjs", "check"],
        enableInternet: true,
        env: { OPENAI_API_KEY: recording, AI_GATEWAY_API_KEY: judge },
      },
    ]);
    expect(
      (await slot.fetch(new Request("https://factory/check", { method: "POST", body: "busy" })))
        .status,
    ).toBe(503);
    await writer.close();
    const spend = localSpend("test", 10, "owner");
    const slotLocal = {
      fetch: localCheck({}, { key: "test", reserve: () => spend.reserveMedia(10) }),
    };
    const local = await checkUpload(
      slotLocal,
      { ...policy, limitMicrousd: 10 },
      new Blob([chunk]).stream(),
      controller.signal,
    );
    // The unsupported recording cost zero. Another job can use the entire cap.
    expect(spend.reserveMedia(10)).toBeTypeOf("function");
    const denied = await checkUpload(
      slotLocal,
      { ...policy, limitMicrousd: 10 },
      new Blob([chunk]).stream(),
      controller.signal,
    );
    expect(denied.status).toBe(402);
    for (const result of [await pending, local]) {
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({
        error: "media-refused",
        category: "unsupported-type",
        reason: "This kind of file can't be sent here. Send a photo or a voice recording instead.",
        calls: 0,
        spentMicrousd: 0,
      });
    }
  } finally {
    controller.abort();
    server.closeAllConnections();
    server.close();
  }
});
