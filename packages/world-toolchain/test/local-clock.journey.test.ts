// test-tier: 1
// test-seconds: 23
// test-claim: The installed world tells an away player who owes sealed orders after quiet hours in under ten real seconds.
// test-reason: The CLI, workerd alarms, PostgreSQL and the signed storyteller webhook must share a clock.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { expect, it, onTestFinished } from "vitest";
import { roundsGame } from "../../../apps/runtime/test/rounds-game.js";
import { privateLighthouseSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { installRuntime } from "./installed-runtime.js";

const origin = "https://teller.example";
const url = origin + "/news";
const minute = 60_000;

// Give the installed Miniflare an offline HTTPS recipient. The SDK answers the
// subscription challenge and checks the signature on the Worker's real POST.
const recipient = (port: number) => `
  import { createRequire } from "node:module";
  const require = createRequire(createRequire(import.meta.url).resolve("wrangler/package.json"));
  const mf = require("miniflare");
  const outboundService = async request => {
    if (request.url !== "${url}") throw new Error("Unexpected destination");
    return fetch("http://127.0.0.1:${port}", {method:"POST", headers:[...request.headers], body:await request.text()});
  };
  require.cache[require.resolve("miniflare")].exports = {
    ...mf,
    convertV4MiniflareOptions: options => mf.convertV4MiniflareOptions({ ...options, outboundService }),
  };
`;

it("delivers an away reminder to the player who still owes orders", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "local-clock-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const { env } = await installRuntime(cwd);
  const game = roundsGame("beacon.hammer", { deadlineMs: 60 * minute, remindMs: 15 * minute });
  await writePack(
    join(cwd, "pack"),
    await editVisitorPolicy(await privateLighthouseSource(), (policy) => ({
      ...policy,
      sharedGuests: true,
      games: [{ ...game, players: { min: 2, max: 2 } }],
    })),
  );
  const feed = new EventsClientExtension({ webhook: { url } });
  const handle = feed.createWebhookHandler();
  const posts: unknown[] = [];
  const server = createServer(async (request, reply) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const response = await handle(
      new Request(url, {
        method: "POST",
        headers: request.headers as Record<string, string>,
        body,
      }),
    );
    if (response.ok && JSON.parse(body).name === "visitor.news") posts.push(JSON.parse(body));
    reply
      .writeHead(response.status, Object.fromEntries(response.headers))
      .end(await response.text());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => {
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing webhook address");
  const preload = join(cwd, "recipient.mjs");
  await writeFile(preload, recipient(address.port));
  const world = spawn(
    process.execPath,
    [
      "node_modules/.bin/clockgrove",
      "world",
      "dev",
      "--ephemeral",
      "--port",
      "0",
      "--pack",
      "pack",
      "--client-origin",
      origin,
    ],
    { cwd, env: { ...env, NODE_OPTIONS: `--import="${preload}"` } },
  );
  const closed = once(world, "close");
  let errors = "";
  world.stderr.setEncoding("utf8").on("data", (chunk) => {
    errors += chunk;
  });
  const client = new Client(
    { name: "teller", version: "1.0.0" },
    {
      versionNegotiation: { mode: { pin: "2026-07-28" } },
      extensions: [feed],
    },
  );
  try {
    const lines = createInterface({ input: world.stdout });
    const { value } = await lines[Symbol.asyncIterator]().next();
    if (!value) throw new Error(errors || "World stopped before ready");
    const ready = JSON.parse(value);
    const jump = (spanMs: number, credential = ready.owner.credential) =>
      fetch(new URL("/v1/runtime/clock/advance-wall", ready.origin), {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ ...ready.scope, spanMs }),
      });
    expect((await jump(minute, ready.player.credential)).status).toBe(403);
    expect((await jump(-1)).status).toBe(400);
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", ready.origin)));
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const first = result.content[0];
      if (first?.type !== "text" || result.isError) throw new Error(name + " failed");
      return JSON.parse(first.text);
    };
    const { token } = await call("shared_join");
    const other = await call("shared_join");
    const current = Math.floor(Date.now() / minute) % 1440;
    const agreement = {
      on: true,
      kinds: ["turn"],
      timeZone: "UTC",
      quietHours: {
        startMinute: (current + 13) % 1440,
        endMinute: (current + 30) % 1440,
      },
    };
    expect(await call("news", { token, ...agreement })).toMatchObject(agreement);
    await feed.subscribe({ name: "visitor.news", arguments: { token }, delivery: "webhook" });
    expect(
      (
        await call("play_act", {
          token: other.token,
          action: { kind: "game-orders", gameId: "game-1", round: 1, orders: [] },
        })
      ).outcome.status,
    ).toBe("committed");
    expect((await call("play_games", { token })).playing[0].turn).toMatchObject({
      round: 1,
      done: false,
    });
    const start = performance.now();
    const advance = async (minutes: number) => {
      const response = await jump(minutes * minute);
      expect(response.status, errors).toBe(200);
      return ((await response.json()) as { nowMs: number }).nowMs;
    };
    const before = Date.now();
    // Already away but still before quiet hours. The opening alone is old news.
    const away = await advance(11);
    expect(away).toBeGreaterThanOrEqual(before + 11 * minute);
    expect(posts).toEqual([]);
    const night = await advance(9);
    expect(night).toBeGreaterThanOrEqual(before + 20 * minute);
    expect(posts).toEqual([]);
    const morning = await advance(15);
    expect(morning).toBeGreaterThanOrEqual(night + 15 * minute);
    expect(morning).toBeLessThanOrEqual(Date.now() + 35 * minute);
    expect(posts, errors).toMatchObject([
      {
        name: "visitor.news",
        data: { handle: expect.stringMatching(/^sub_/u) },
      },
    ]);
    expect(performance.now() - start).toBeLessThan(10_000);
  } finally {
    await client.close();
    world.kill("SIGTERM");
    await closed;
  }
});
