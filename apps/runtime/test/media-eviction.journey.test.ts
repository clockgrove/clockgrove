// test-tier: 1
// test-seconds: 20
// test-reason: Starts the private HTTP host and real picture renderers.
// test-claim: Rebuilt media owners reuse only a current process and its live art.

import { createHash } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { decodeBrowserScope } from "@clockgrove/contracts";
import { expect, it, onTestFinished, vi } from "vitest";
// @ts-expect-error -- the deployment helpers run directly in Node.
import { bindFactory, bindPlayerMedia } from "../../../scripts/ci/media-factory-deploy.mjs";
// @ts-expect-error -- the container entrypoint runs directly in Node.
import { checkContainer, mediaContainer } from "../../media-factory/container.mjs";
// @ts-expect-error -- repository-local command fixtures have no declarations.
import { answer, files, ink } from "../../media-factory/test/fixture.mjs";
import { MediaCheckDO, MediaFactoryDO, type RuntimeEnvironment } from "../src/cloudflare-entry.js";
import { containerFactory, type FactoryState } from "../src/media-container.js";
import { type WorldMedia, warmMedia, worldTurn } from "../src/world-media.js";
import { holdMediaTime } from "./media-time.js";

function mediaLogs() {
  const logs = vi.spyOn(console, "log").mockImplementation(() => {});
  const events = () =>
    logs.mock.calls
      .map(([line]) => JSON.parse(line))
      .filter((line) => line.event !== "database_work");
  return { logs, events };
}

// Supply Cloudflare's lifecycle, storage and port bridge around the real owners and HTTP host.
function bridge(check = false) {
  const worker = { name: "world", migrations: [], durable_objects: { bindings: [] }, vars: {} };
  const bind = check ? bindPlayerMedia : bindFactory;
  bind(worker, { container: { class_name: check ? "MediaCheckDO" : "MediaFactoryDO" } }, "image");
  expect(worker).toMatchObject({ version_metadata: { binding: "QUALIFICATION_VERSION" } });
  let server: Server;
  let starts = 0;
  let destroys = 0;
  let puts = 0;
  type Launch = Parameters<NonNullable<FactoryState["storage"]>["put"]>[1];
  const saved = new Map<string, Launch>();
  const launch = () => {
    server = (check ? checkContainer({}) : mediaContainer()).listen(0, "127.0.0.1");
  };
  onTestFinished(() => {
    server?.close();
  });
  const container: FactoryState["container"] = {
    running: false,
    start() {
      starts++;
      this.running = true;
      launch();
    },
    async destroy() {
      destroys++;
      this.running = false;
      server.close();
    },
    async setInactivityTimeout() {
      if (!server.listening) await once(server, "listening");
    },
    getTcpPort() {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing port");
      return {
        fetch(url, init) {
          if (init?.method === "PUT") puts++;
          const options: RequestInit = { ...init, duplex: "half" };
          return fetch("http://127.0.0.1:" + address.port + new URL(url).pathname, options);
        },
      };
    },
  };
  const state = {
    container,
    waitUntil() {},
    storage: {
      async get(key: string) {
        return saved.get(key);
      },
      async put(key: string, value: Launch) {
        saved.set(key, value);
      },
      async delete(key: string) {
        return saved.delete(key);
      },
    },
  };
  return {
    state,
    saved,
    counts: () => [starts, destroys, puts],
    loseArt() {
      server.close();
      launch();
    },
  };
}

it("draws after eviction, reuses live art and replaces stale launches", async () => {
  const { state, counts, saved, loseArt } = bridge();
  const { logs, events } = mediaLogs();
  onTestFinished(() => logs.mockRestore());
  const art = new Map<string, Uint8Array<ArrayBuffer>>();
  function install(style: string) {
    const bytes = new TextEncoder().encode(JSON.stringify({ look: { ...ink, style }, files }));
    const digest = createHash("sha256").update(bytes).digest("hex");
    art.set("factory/" + digest + ".json", bytes);
    return digest;
  }
  let digest = install("ink");
  const owner = (id = "release", key = "private credential") =>
    new MediaFactoryDO(state, {
      QUALIFICATION_VERSION: { id },
      WORLD_MEDIA: JSON.stringify({ paid: {} }),
      VERCEL_AI_GATEWAY_API_KEY: key,
      ASSETS_BUCKET: {
        async get(name: string) {
          return { arrayBuffer: async () => art.get(name)!.buffer };
        },
      },
    } as unknown as RuntimeEnvironment);
  const draw = async (slot: MediaFactoryDO) => {
    const response = await slot.fetch(
      new Request("https://factory/draw", {
        method: "POST",
        body: JSON.stringify({ digest, answer, format: "png" }) + "\n",
      }),
    );
    expect(response.status).toBe(200);
    expect(
      Buffer.from(await response.arrayBuffer()).includes(Buffer.from("89504e470d0a1a0a", "hex")),
    ).toBe(true);
  };
  await draw(owner());
  const times = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    await draw(owner());
    times.push(Math.round(performance.now() - start));
  }
  console.info("Rebuilt owner draw times in ms", times);
  expect(counts()).toEqual([1, 0, 1]);
  const same = owner();
  await draw(same);
  loseArt();
  await draw(same);
  expect(counts()).toEqual([1, 0, 2]);
  digest = install("other");
  await draw(owner());
  expect(counts()).toEqual([1, 0, 3]);
  await draw(owner("next"));
  await draw(owner("next", "changed"));
  expect(counts()).toEqual([3, 2, 5]);
  expect([...saved.values()]).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)]);
  saved.clear();
  await draw(owner("next", "changed"));
  expect(counts()).toEqual([4, 3, 6]);
  expect(events()).toHaveLength(4);
  for (const event of events())
    expect(event).toEqual({
      event: "media_cold_start",
      role: "media",
      totalMs: expect.any(Number),
    });
});

it("logs interrupted cold starts once across retries and eviction", async () => {
  const { state, counts } = bridge();
  const { logs, events } = mediaLogs();
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  onTestFinished(() => {
    clock.mockRestore();
    logs.mockRestore();
  });
  const warm = (owner: MediaFactoryDO) =>
    owner.fetch(new Request("https://factory/warm", { method: "POST" }));
  for (const id of ["retry", "evict"]) {
    const rebuild = () =>
      new MediaFactoryDO(state, { QUALIFICATION_VERSION: { id } } as RuntimeEnvironment);
    const owner = rebuild();
    vi.spyOn(state.container, "setInactivityTimeout").mockRejectedValueOnce(
      new Error("interrupted"),
    );
    await expect(warm(owner)).rejects.toThrow("interrupted");
    expect(events()).toHaveLength(0);
    clock.mockReturnValue(Date.now() + 35000);
    expect((await warm(id === "retry" ? owner : rebuild())).status).toBe(204);
    expect((await warm(rebuild())).status).toBe(204);
    expect(events()).toEqual([{ event: "media_cold_start", role: "media", totalMs: 35000 }]);
    logs.mockClear();
  }
  expect(counts()).toEqual([2, 1, 0]);
});

it("reattaches the checking owner and discards a changed checker credential", async () => {
  const { state, counts } = bridge(true);
  const check = async (key: string) => {
    const slot = new MediaCheckDO(state, {
      QUALIFICATION_VERSION: { id: "release" },
      OPENAI_API_KEY: key,
    } as RuntimeEnvironment);
    const policy = {
      kind: "sound",
      mode: "invited",
      keep: "file",
      filters: { violence: true, hate: true, words: null },
      limitMicrousd: 0,
    };
    const response = await slot.fetch(
      new Request("https://factory/check", {
        method: "POST",
        body: JSON.stringify(policy) + "\ninvalid audio",
      }),
    );
    expect(await response.json()).toMatchObject({ category: "unsupported-type" });
  };
  await check("first");
  await check("first");
  expect(counts()).toEqual([1, 0, 0]);
  await check("second");
  expect(counts()).toEqual([2, 1, 0]);
});

it("starts the next free slot without waiting for readiness or rendering a frame", async () => {
  const { state, counts } = bridge();
  const owner = new MediaFactoryDO(state, {
    QUALIFICATION_VERSION: { id: "release" },
  } as RuntimeEnvironment);
  const keys: (string | undefined)[] = [];
  const pending: Promise<unknown>[] = [];
  const factory: WorldMedia = {
    ...containerFactory((key) => {
      keys.push(key);
      return owner;
    }),
    retain(start) {
      const work = start();
      pending.push(work);
      return work;
    },
    settings: { look: ink, files },
    store: () => ({ async shipped() {} }) as unknown as ReturnType<WorldMedia["store"]>,
  };
  const player = { principalId: "reader", personaId: "guest" };
  const gate = Promise.withResolvers<void>();
  const ready = state.container.setInactivityTimeout;
  state.container.setInactivityTimeout = async (ms) => {
    await gate.promise;
    await ready(ms);
  };
  warmMedia(factory, player, async () => ({ pictures: false, sound: false }));
  await Promise.all(pending);
  expect(keys).toEqual([]);
  const started = Promise.withResolvers<void>();
  const start = state.container.start.bind(state.container);
  state.container.start = (options) => {
    start(options);
    started.resolve();
  };
  expect(warmMedia(factory, player, async () => ({ sound: true }))).toBeUndefined();
  await started.promise;
  warmMedia(factory, player, async () => ({ pictures: true }));
  gate.resolve();
  await Promise.all(pending);
  expect(counts()).toEqual([1, 0, 0]);
  holdMediaTime();
  const result = await worldTurn(
    factory,
    {
      scope: decodeBrowserScope({ tenantId: "t", worldId: "w", timelineId: "l", spaceId: "s" }),
      automatic: true,
      story: async () => undefined,
      holder: JSON.stringify(["reader", "guest"]),
      grant: async () => ({ allowed: ["picture"], granted: ["picture"] }),
      presents: "pictures",
      answer,
    },
    "pictures",
  );
  expect(result.content.at(-1)?.type).toBe("image");
  expect(keys).toEqual([expect.any(String), keys[0], keys[0]]);
  expect(counts()).toEqual([1, 0, 0]);
});
