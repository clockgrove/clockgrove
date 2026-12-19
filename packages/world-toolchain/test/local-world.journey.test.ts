import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { expect, it } from "vitest";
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

async function prepareShowcase(sample: string) {
  await cp(resolve(import.meta.dirname, "../../../worlds/fixture/reference"), sample, {
    recursive: true,
  });
  const scenarioPath = join(sample, "local-scenarios/showcase.json");
  const scenario = JSON.parse(await readFile(scenarioPath, "utf8"));
  scenario.steps.push({
    as: "owner",
    post: "/v1/runtime/talk",
    body: {
      version: 1,
      tenantId: `\${tenantId}`,
      worldId: `\${worldId}`,
      timelineId: `\${timelineId}`,
      spaceId: `\${spaceId}`,
      sessionId: `\${session}`,
      messageId: "scenario-wake",
      text: "Good evening",
    },
  });
  await writeFile(scenarioPath, JSON.stringify(scenario));
  const manifestPath = join(sample, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const path = "policies/visitors.json";
  const policy = JSON.stringify({
    type: "clockgrove.visitor-policy",
    schemaVersion: 1,
    entrySpaceId: "fixture.neighborhood",
    spaces: [
      {
        id: "fixture.neighborhood",
        name: "Neighborhood",
        description: "A stair leads north to the store.",
        exits: [{ name: "north", to: "fixture.zz-household-store" }],
      },
      {
        id: "fixture.zz-household-store",
        name: "Store",
        description: "Climb back up to the neighborhood.",
        exits: [{ name: "up", to: "fixture.neighborhood" }],
      },
    ],
    entities: [],
  });
  await writeFile(join(sample, "resources", path), policy);
  manifest.policies.push({
    id: "fixture.visitors",
    version: 1,
    path,
    sha256: createHash("sha256").update(policy).digest("hex"),
  });
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(
    join(sample, "game.json"),
    JSON.stringify({ win: { kind: "moved", spaceId: "fixture.neighborhood" } }),
  );
}

const playGame = `
  import { readFileSync } from "node:fs";
  import { PrivateGameClient } from "@clockgrove/client";
  const { origin } = JSON.parse(readFileSync(0, "utf8"));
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
  console.log(JSON.stringify({ answer, north, up }));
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
    await prepareShowcase(join(scratch, "sample"));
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
    // A named seed makes the CLI compute the projection hash for the extended pack.
    const world = spawn(
      process.execPath,
      [
        "node_modules/.bin/clockgrove",
        "world",
        "dev",
        "--pack",
        "sample",
        "--scenario",
        "showcase",
        "--seed",
        "showcase",
        "--spend-cap",
        "1.50",
        "--port",
        "0",
      ],
      {
        cwd: scratch,
        env: {
          ...env,
          VERCEL_AI_GATEWAY_API_KEY: crypto.randomUUID(),
          NODE_OPTIONS: `${env.NODE_OPTIONS} --import="${provider}"`,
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
      const ready = JSON.parse(value);
      const read = await inspection(value);
      const runClient = async (script: string) => {
        const pending = promisify(execFile)(
          process.execPath,
          ["--input-type=module", "-e", script],
          {
            ...options,
            env,
          },
        );
        pending.child.stdin?.end(value);
        return (await pending).stdout;
      };
      const game = Promise.resolve().then(async () => {
        const result = await runClient(playGame);
        const { answer, north, up } = JSON.parse(result);
        expect(answer.turn).toBe(0);
        expect(north).toMatchObject({ turn: 1, outcome: "playing", look: { name: "Store" } });
        expect(up).toMatchObject({
          turn: 2,
          outcome: "won",
          look: { name: "Neighborhood" },
        });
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
      const showcase = Promise.resolve().then(async () => {
        expect(ready.event).toBe("clockgrove.world.ready");
        expect(ready.pack.id).toBe("clockgrove.fixture-hall");
        expect(ready.scenario).toBe("showcase");
        expect(ready.author).toBeUndefined();
        expect(ready.guide).toBeUndefined();
        expect(ready.investigator).toBeUndefined();
        const result = await runClient(play);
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
        const feature = "decision";
        const alias = "wake.triage";
        const answer = { type: "choice", label: "full_turn", confidence: 0.82 };
        const { calls } = await post("model-calls/search", { feature });
        expect(calls).toMatchObject([
          {
            feature,
            actorId,
            alias,
            callId: expect.any(String),
            text: { answer, request: expect.any(String) },
          },
        ]);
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
            {
              runId,
              sessionId,
              traceId,
              actorId,
              alias,
              feature: "wake-triage",
              decision: "completed",
              label: "full_turn",
              attempts: [{ provider: "scripted", inputTokens: 11, outputTokens: 2 }],
            },
          ],
        });
        const journal = await read("world_journal", { schemaVersion: 1, ...ready.scope });
        const budget = async (limitMicrousd: number) =>
          expect(await post("model-calls/rerun-budget", { limitMicrousd })).toEqual({
            status: "ok",
            limitMicrousd,
          });
        const preview = (count: number) =>
          post("model-calls/rerun", { feature, callId: calls[0].callId, count });
        const sample = {
          answer,
          model: "scripted/wake-triage",
          tokens: { inputTokens: 11, outputTokens: 2 },
          costMicrousd: 12,
          latencyMs: expect.any(Number),
        };
        await budget(24);
        const comparison = await preview(2);
        expect(comparison).toMatchObject({
          status: "ok",
          original: sample,
          reruns: [
            { ...sample, alias },
            { ...sample, alias },
          ],
          frequencies: { full_turn: 2 },
        });
        expect(comparison.namedFrequencies).toEqual({});
        // The previous 24 microdollars remain charged, leaving one less than a sample.
        await budget(35);
        expect(await preview(1)).toEqual({ status: "budget_refused" });
        expect(await read("world_journal", { schemaVersion: 1, ...ready.scope })).toEqual(journal);
        const event = journal.events.find((row: { type: string }) => row.type === "WorldReady");
        expect(event).toMatchObject({ eventId: expect.any(String), commandId: expect.any(String) });
        expect(await read("event_why", { ...scope, eventId: event.eventId })).toMatchObject({
          commandId: event.commandId,
        });
      });
      for (const visit of await Promise.allSettled([showcase, game])) {
        if (visit.status === "rejected") throw visit.reason;
      }
    } finally {
      world.kill("SIGTERM");
      await exited;
    }
    expect(world.exitCode, logs).toBe(0);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
