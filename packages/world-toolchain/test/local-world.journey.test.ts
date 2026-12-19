import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../simulator/test/fixtures/winnability.js";
import { installRuntime } from "./installed-runtime.js";

// Node 26's permission model also gates sockets (`--allow-net`); Node 24 has no such flag.
const NET = process.allowedNodeEnvironmentFlags.has("--allow-net") ? ["--allow-net"] : [];

// Run under Node in the installed project so Vitest cannot resolve the workspace SDK.
const play = `
  import { readFileSync } from "node:fs";
  import { SceneProjectionClient, sceneSocket, WorldClient } from "@clockgrove/client";
  const { origin, scope, player } = JSON.parse(readFileSync(0, "utf8"));
  const credential = async () => player.credential;
  const first = Promise.withResolvers();
  const client = new SceneProjectionClient(scope,
    () => sceneSocket(scope, credential, origin),
    (status, scene) => {
      if (status === "ready") first.resolve(scene.spaceId);
      if (status === "unavailable") first.reject(new Error(status));
    });
  try {
    await client.connect();
    const spaceId = await first.promise;
    const receipt = await new WorldClient(origin).say({ scope, credential }, "fixture.keeper", "Good morning");
    console.log(JSON.stringify({ spaceId, receipt }));
  } finally {
    client.disconnect();
  }
`;

const playGame = `
  import { readFileSync } from "node:fs";
  import { PrivateGameClient, WorldClient } from "@clockgrove/client";
  const { origin, scope, player } = JSON.parse(readFileSync(0, "utf8"));
  const game = (tool, words, traceId) => new PrivateGameClient(origin, (url, init) => {
    const headers = new Headers(init.headers);
    const note = { app: "journey", version: "1", tool, words };
    headers.set("Clockgrove-Call", Buffer.from(JSON.stringify(note)).toString("base64url"));
    headers.set("traceparent", "00-" + traceId + "-123456789abcdef0-01");
    return fetch(url, { ...init, headers });
  });
  const { answer, token } = await game("begin", "Play", "1".repeat(32)).start();
  const move = (exit, trace) => game("walk", "Go " + exit, trace).act(answer.gameId, token, { kind: "move", exit });
  const north = await move("north", "2".repeat(32));
  const up = await move("up", "3".repeat(32));
  const world = new WorldClient(origin);
  const credential = async () => player.credential;
  const access = { scope, credential };
  const visitor = {
    before: await world.moveVisitor(access, "north"),
    joined: await world.joinVisitor(access),
    missing: await world.moveVisitor(access, "west"),
    said: await world.sayVisitor(access, "Hello"),
    gestured: await world.emoteVisitor(access, "waves"),
    whispered: await world.whisperVisitor(access, "missing-persona", "Hello"),
    gallery: await world.moveVisitor(access, "north"),
    tower: await world.moveVisitor(access, "up"),
    map: await world.readVisitorMap(credential, scope, new AbortController().signal),
  };
  console.log(JSON.stringify({ answer, north, up, visitor }));
`;

// Only replace the external provider. The installed gateway must still meter and record the turn.
const gateway = `
  const local = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input.url ?? input);
    if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return local(input, init);
    if (url.origin !== "https://ai-gateway.vercel.sh" || init?.method !== "POST")
      throw new Error("Unexpected external request");
    const parts = [
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: '{"reply":"Welcome, keeper.","command":null}' },
      { type: "text-end", id: "t" },
      { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: {
        inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 50, text: 50, reasoning: 0 },
      } },
    ];
    return Promise.resolve(new Response(parts.map(part => "data: " + JSON.stringify(part) + "\\n\\n").join(""),
      { headers: { "content-type": "text/event-stream" } }));
  };
`;

async function inspection(line: string) {
  const { origin, mcpUrl, owner, player } = JSON.parse(line);
  expect(mcpUrl).toBe(`${origin}/mcp`);
  const request = (credential: string, method: string, params: object) =>
    fetch(mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credential}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const listing = await request(owner.credential, "tools/list", {});
  expect(listing.status).toBe(200);
  const { tools } = JSON.parse(await listing.text()).result;
  const names = tools.map((tool: { name: string }) => tool.name);
  const denied = async (name: string, args: object) => {
    const response = await request(player.credential, "tools/call", { name, arguments: args });
    expect(response.status, name).toBe(403);
  };
  for (const name of names) await denied(name, {});
  return async (name: string, args: object) => {
    expect(names).toContain(name);
    await denied(name, args);
    const response = await request(owner.credential, "tools/call", { name, arguments: args });
    expect(response.status, name).toBe(200);
    const rpc = JSON.parse(await response.text());
    const result = JSON.parse(rpc.result.content[0].text);
    expect(result, name).toMatchObject({ ok: true, status: 200 });
    return result.value;
  };
}

it("plays the installed local world through the packed client and shuts down cleanly", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "installed-world-"));
  try {
    const options = await installRuntime(scratch, true);
    await cp(
      resolve(import.meta.dirname, "../../../worlds/fixture/reference"),
      join(scratch, "sample"),
      {
        recursive: true,
      },
    );
    await writeLighthouseGame(
      join(scratch, "game"),
      { win: { kind: "moved", spaceId: "beacon.tower" } },
      "cyclic",
    );
    const provider = join(scratch, "provider.mjs");
    await writeFile(provider, gateway);
    const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
    const env = {
      ...options.env,
      VERCEL_AI_GATEWAY_API_KEY: "",
      XDG_STATE_HOME: scratch,
      PATH: `${postgres}:${process.env.PATH}`,
      // Restrict the launcher and its Node child to the installation and PostgreSQL tools.
      NODE_OPTIONS: `--permission --allow-fs-read="${scratch}" --allow-fs-write="${scratch}" --allow-fs-read="${postgres}" --allow-child-process ${NET.join(" ")}`,
    };
    async function serve(pack: string, args: string[], visit: (line: string) => Promise<void>) {
      const world = spawn(
        process.execPath,
        ["node_modules/.bin/clockgrove", "world", "dev", "--pack", pack, ...args, "--port", "0"],
        {
          cwd: scratch,
          env: {
            ...env,
            XDG_STATE_HOME: join(scratch, `${pack}-state`),
            ...(pack === "sample" && {
              VERCEL_AI_GATEWAY_API_KEY: crypto.randomUUID(),
              NODE_OPTIONS: `${env.NODE_OPTIONS} --import="${provider}"`,
            }),
          },
          timeout: options.timeout,
        },
      );
      const exited = once(world, "close");
      let logs = "";
      world.stderr.setEncoding("utf8").on("data", (text) => {
        logs += text;
      });
      try {
        const lines = createInterface({ input: world.stdout });
        const { value } = await lines[Symbol.asyncIterator]().next();
        if (!value) throw new Error(`World exited before ready: ${logs}`);
        await visit(value);
      } finally {
        world.kill("SIGTERM");
        await exited;
      }
      expect(world.exitCode, logs).toBe(0);
    }
    const showcase = serve(
      "sample",
      ["--scenario", "showcase", "--spend-cap", "1.50"],
      async (value) => {
        const ready = JSON.parse(value);
        expect(ready.event).toBe("clockgrove.world.ready");
        expect(ready.pack.id).toBe("clockgrove.fixture-hall");
        expect(ready.scenario).toBe("showcase");
        expect(ready.author).toBeUndefined();
        expect(ready.guide).toBeUndefined();
        expect(ready.investigator).toBeUndefined();
        const result = execFileSync(process.execPath, ["--input-type=module", "-e", play], {
          ...options,
          env,
          input: value,
        });
        expect(JSON.parse(result)).toMatchObject({
          spaceId: "fixture.neighborhood",
          receipt: {
            type: "public_say",
            speech: {
              speakerId: "fixture.keeper",
              text: "Chitters aloud (scripted fixture line).",
            },
            attribution: { principalId: "principal-player" },
          },
        });
        const read = await inspection(value);
        const scope = { version: 1, ...ready.scope };
        const traceId = "abcd1234".repeat(4);
        const post = async (path: string, fields: object) => {
          const response = await fetch(`${ready.origin}/v1/runtime/${path}`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${ready.owner.credential}`,
              "content-type": "application/json",
              ...(path === "talk" && { traceparent: `00-${traceId}-123456789abcdef0-01` }),
            },
            body: JSON.stringify({ ...scope, ...fields }),
          });
          expect(response.status, path).toBe(200);
          return JSON.parse(await response.text());
        };
        const actorId = "fixture.keeper";
        const { sessionId } = await post("conversations/create", { actorId });
        expect(
          await post("talk", { sessionId, messageId: "inspection", text: "Hello" }),
        ).toMatchObject({
          reply: { text: "Welcome, keeper." },
        });
        const { runs } = await read("run_search", { ...scope, sessionId });
        expect(runs).toMatchObject([{ runId: expect.any(String), status: "completed" }]);
        const { runId } = runs[0];
        expect(await read("run_receipt", { ...scope, runId })).toMatchObject({
          runs: [{ runId, sessionId, status: "completed" }],
        });
        expect(await read("model_call_search", { ...scope, traceId })).toMatchObject({
          calls: [
            {
              runId,
              sessionId,
              traceId,
              actorId,
              feature: "talk",
              decision: "primary",
              attempts: [{ inputTokens: 100, outputTokens: 50 }],
            },
          ],
        });
        const journal = await read("world_journal", { schemaVersion: 1, ...ready.scope });
        const event = journal.events.find((row: { type: string }) => row.type === "WorldReady");
        expect(event).toMatchObject({ eventId: expect.any(String), commandId: expect.any(String) });
        expect(await read("event_why", { ...scope, eventId: event.eventId })).toMatchObject({
          commandId: event.commandId,
        });
      },
    );
    const game = serve("game", [], async (line) => {
      const result = execFileSync(process.execPath, ["--input-type=module", "-e", playGame], {
        ...options,
        env,
        input: line,
      });
      const { answer, north, up, visitor } = JSON.parse(result);
      const hall = { ok: true, visitorSpaceId: "beacon.hall" };
      expect(visitor).toMatchObject({
        before: { ok: false, code: "not-joined", reason: "Join as a visitor first." },
        joined: hall,
        missing: { ok: false, code: "no-exit", reason: "There is no such exit here." },
        said: hall,
        gestured: hall,
        whispered: { ok: false, code: "absent", reason: "Recipient unavailable." },
        gallery: { ok: true, visitorSpaceId: "beacon.gallery" },
        tower: { ok: true, visitorSpaceId: "beacon.tower" },
      });
      expect(visitor.map.places).toEqual([
        {
          spaceId: "beacon.hall",
          name: "Lighthouse hall",
          exits: [
            { name: "north", taken: true, to: "beacon.gallery" },
            { name: "east", taken: false },
          ],
        },
        {
          spaceId: "beacon.gallery",
          name: "Chart gallery",
          exits: [
            { name: "south", taken: false, to: "beacon.hall" },
            { name: "up", taken: true, to: "beacon.tower" },
          ],
        },
        {
          spaceId: "beacon.tower",
          name: "Lantern room",
          exits: [{ name: "down", taken: false, to: "beacon.gallery" }],
        },
      ]);
      expect(answer.turn).toBe(0);
      expect(north).toMatchObject({ turn: 1, outcome: "playing" });
      expect(up).toMatchObject({
        turn: 2,
        outcome: "won",
        look: { name: "Lantern room" },
      });
      const read = await inspection(line);
      const note = { app: "journey", version: "1" };
      expect(await read("game_client_calls", { gameId: answer.gameId })).toMatchObject({
        calls: [
          {
            ...note,
            sequence: 1,
            tool: "begin",
            words: "Play",
            traceId: "1".repeat(32),
            outcome: "started",
            journalPosition: 1,
          },
          {
            ...note,
            sequence: 2,
            tool: "walk",
            words: "Go north",
            traceId: "2".repeat(32),
            outcome: "ok",
            journalPosition: 2,
            commandId: "2",
          },
          {
            ...note,
            sequence: 3,
            tool: "walk",
            words: "Go up",
            traceId: "3".repeat(32),
            outcome: "won",
            journalPosition: 3,
            commandId: "3",
            rule: "win",
          },
        ],
      });
    });
    for (const visit of await Promise.allSettled([showcase, game])) {
      if (visit.status === "rejected") throw visit.reason;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
