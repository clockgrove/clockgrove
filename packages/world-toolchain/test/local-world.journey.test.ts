import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { installRuntime } from "./installed-runtime.js";

// Node 26's permission model also gates sockets (`--allow-net`); Node 24 has no such flag.
const NET = process.allowedNodeEnvironmentFlags.has("--allow-net") ? ["--allow-net"] : [];

// Run under Node in the installed project so Vitest cannot resolve the workspace SDK.
const play = `
  import { readFileSync } from "node:fs";
  import { SceneProjectionClient, sceneSocket, WorldClient } from "@clockgrove/client";
  const { origin, scope, player, owner } = JSON.parse(readFileSync(0, "utf8"));
  const credential = async () => player.credential;
  const observer = async () => owner.credential;
  const first = Promise.withResolvers();
  const connected = Promise.withResolvers();
  const changed = Promise.withResolvers();
  const client = new SceneProjectionClient(scope,
    () => sceneSocket(scope, credential, origin),
    (status, scene) => {
      if (status === "ready") first.resolve(scene);
      if (status === "unavailable") first.reject(new Error(status));
    });
  const objectId = "fixture.trash-can";
  const second = new SceneProjectionClient(scope,
    () => sceneSocket(scope, observer, origin),
    (status, scene) => {
      if (status === "unavailable") connected.reject(new Error(status));
      if (status !== "ready") return;
      connected.resolve(scene);
      if (scene.entities.find(entity => entity.objectId === objectId)?.pose?.coordinates[0] === "12500")
        changed.resolve(scene);
    });
  try {
    await Promise.all([client.connect(), second.connect()]);
    const [scene, before] = await Promise.all([first.promise, connected.promise]);
    const world = new WorldClient(origin);
    const settle = (credential, commandId) => world.moveObjectWithinSpace({ scope, credential }, {
      commandId, issuedAt: new Date().toISOString(), expectedRevision: BigInt(scene.revision),
      routingEpoch: "1", authorityEpoch: "1", objectId,
      pose: { frameId: "frame-grove", frameVersion: 1, coordinates: ["12500", "11000"] },
    });
    const denied = await settle(observer, "ungranted");
    const move = await settle(credential, "settle");
    const after = move.status === "committed" ? await changed.promise : undefined;
    const receipt = await world.say({ scope, credential }, "fixture.keeper", "Good morning");
    console.log(JSON.stringify({ spaceId: scene.spaceId, receipt, denied, move,
      initial: before.entities.find(entity => entity.objectId === objectId)?.pose,
      revision: after?.revision, pose: after?.entities.find(entity => entity.objectId === objectId)?.pose }));
  } finally {
    client.disconnect();
    second.disconnect();
  }
`;

const alternateSystem = "Triage every wake as briefly as possible.";

// Two variants of two samples at 12 microdollars each, then one sample over budget and one ungranted.
const rerun = `
  import { readFileSync } from "node:fs";
  import { ModelRerunClient } from "@clockgrove/client";
  const { origin, scope, player, owner, callId } = JSON.parse(readFileSync(0, "utf8"));
  const reruns = new ModelRerunClient(origin);
  const request = { feature: "decision", callId };
  const funded = await reruns.setBudget(scope, 48, owner.credential);
  const compared = await reruns.rerun(scope, { ...request, count: 2,
    variants: [{}, { system: ${JSON.stringify(alternateSystem)} }] }, owner.credential);
  const topped = await reruns.setBudget(scope, 59, owner.credential);
  const overBudget = await reruns.rerun(scope, { ...request, count: 1 }, owner.credential);
  const ungranted = await reruns.rerun(scope, { ...request, count: 1 }, player.credential);
  console.log(JSON.stringify({ funded, compared, topped, overBudget, ungranted }));
`;

const playWithMove = `
  import { readFileSync } from "node:fs";
  import { SceneProjectionClient, sceneSocket, WorldClient } from "@clockgrove/client";
  const { origin, scope, player, owner } = JSON.parse(readFileSync(0, "utf8"));
  const credential = async () => player.credential;
  const observer = async () => owner.credential;
  const first = Promise.withResolvers();
  const connected = Promise.withResolvers();
  const changed = Promise.withResolvers();
  const client = new SceneProjectionClient(scope,
    () => sceneSocket(scope, credential, origin),
    (status, scene) => {
      if (status === "ready") first.resolve(scene);
      if (status === "unavailable") first.reject(new Error(status));
    });
  const objectId = "fixture.trash-can";
  const second = new SceneProjectionClient(scope,
    () => sceneSocket(scope, observer, origin),
    (status, scene) => {
      if (status === "unavailable") connected.reject(new Error(status));
      if (status !== "ready") return;
      connected.resolve(scene);
      if (scene.entities.find(entity => entity.objectId === objectId)?.pose?.coordinates[0] === "12500")
        changed.resolve(scene);
    });
  try {
    await Promise.all([client.connect(), second.connect()]);
    const [scene, before] = await Promise.all([first.promise, connected.promise]);
    const world = new WorldClient(origin);
    const settle = (credential, commandId) => world.moveObjectWithinSpace({ scope, credential }, {
      commandId, issuedAt: new Date().toISOString(), expectedRevision: BigInt(scene.revision),
      routingEpoch: "1", authorityEpoch: "1", objectId,
      pose: { frameId: "frame-grove", frameVersion: 1, coordinates: ["12500", "11000"] },
    });
    const denied = await settle(observer, "ungranted");
    const move = await settle(credential, "settle");
    const after = move.status === "committed" ? await changed.promise : undefined;
    const receipt = await world.say({ scope, credential }, "fixture.keeper", "Good morning");
    console.log(JSON.stringify({ spaceId: scene.spaceId, receipt, denied, move,
      initial: before.entities.find(entity => entity.objectId === objectId)?.pose,
      revision: after?.revision, pose: after?.entities.find(entity => entity.objectId === objectId)?.pose }));
  } finally {
    client.disconnect();
    second.disconnect();
  }
`;

const look = `
  import { readFileSync } from "node:fs";
  import { SceneProjectionClient, sceneSocket } from "@clockgrove/client";
  const { origin, scope, player } = JSON.parse(readFileSync(0, "utf8"));
  const first = Promise.withResolvers();
  const client = new SceneProjectionClient(scope,
    () => sceneSocket(scope, async () => player.credential, origin),
    (status, scene) => {
      if (status === "ready") first.resolve(scene);
      if (status === "unavailable") first.reject(new Error(status));
    });
  try {
    await client.connect();
    const scene = await first.promise;
    console.log(JSON.stringify({ spaceId: scene.spaceId, objectIds: scene.entities.map(entity => entity.objectId) }));
  } finally {
    client.disconnect();
  }
`;

async function listFiles(directory: string) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(directory, join(entry.parentPath, entry.name)));
}

async function prepareShowcase(reference: string, sample: string) {
  await cp(reference, sample, { recursive: true });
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
  const physics = { type: "clockgrove.physics", version: 1 };
  manifest.components.push(physics);
  const food = manifest.archetypes.find(
    (entry: { path: string }) => entry.path === "archetypes/food-source.json",
  );
  const foodPath = join(sample, "resources", food.path);
  const archetype = JSON.parse(await readFile(foodPath, "utf8"));
  archetype.components[physics.type] = {
    ...physics,
    state: { movable: true, mass: 450, material: "granite", shape: "sphere", breakable: false },
  };
  const bytes = JSON.stringify(archetype);
  await writeFile(foodPath, bytes);
  food.sha256 = createHash("sha256").update(bytes).digest("hex");
  const path = "policies/visitors.json";
  const policy = JSON.stringify({
    type: "clockgrove.visitor-policy",
    schemaVersion: 1,
    entrySpaceId: "fixture.neighborhood",
    game: { win: { kind: "moved", spaceId: "fixture.neighborhood" } },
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
  onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const options = await installRuntime(scratch, true);
  const reference = join(scratch, "node_modules/clockgrove/examples/reference");
  const source = resolve(import.meta.dirname, "../../../worlds/fixture/reference");
  const files = await readdir(source, { recursive: true, withFileTypes: true });
  for (const file of files) {
    if (!file.isFile()) continue;
    const path = relative(source, join(file.parentPath, file.name));
    expect(
      (await readFile(join(reference, path))).equals(await readFile(join(source, path))),
      path,
    ).toBe(true);
  }
  const fixture = join(scratch, "node_modules/clockgrove/examples/fixture");
  const pack = resolve(source, "..");
  const shipped = (await listFiles(fixture)).sort();
  const resources = (await listFiles(join(pack, "resources"))).map((path) =>
    join("resources", path),
  );
  expect(shipped).toEqual(["README.md", "manifest.json", "runtime.json", ...resources].sort());
  for (const path of shipped) {
    const origin = join(pack, path === "runtime.json" ? "reference/runtime.json" : path);
    expect((await readFile(join(fixture, path))).equals(await readFile(origin)), path).toBe(true);
  }
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const env = {
    ...options.env,
    VERCEL_AI_GATEWAY_API_KEY: "",
    XDG_STATE_HOME: scratch,
    PATH: `${postgres}:${process.env.PATH}`,
    // Restrict the launcher and its Node child to the installation and PostgreSQL tools.
    NODE_OPTIONS: `--permission --allow-fs-read="${scratch}" --allow-fs-write="${scratch}" --allow-fs-read="${postgres}" --allow-child-process ${NET.join(" ")}`,
  };
  const runClient = async (script: string, input: string) => {
    const pending = promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
      ...options,
      env,
    });
    pending.child.stdin?.end(input);
    return (await pending).stdout;
  };
  await playWorld(["--example", "reference"], env);
  const beacon = await startWorld(["--example", "fixture"], env);
  let code: number | null;
  try {
    const ready = JSON.parse(beacon.value);
    expect(ready.event).toBe("clockgrove.world.ready");
    expect(ready.pack.id).toBe("clockgrove.test-world");
    const scene = JSON.parse(await runClient(look, beacon.value));
    expect(scene.spaceId).toBe("beacon.hall");
    expect(scene.objectIds).toContain("beacon.lamp");
  } finally {
    code = await beacon.stop();
  }
  expect(code, beacon.logs()).toBe(0);
  await prepareShowcase(reference, join(scratch, "sample"));
  const provider = join(scratch, "provider.mjs");
  await writeFile(provider, gateway);
  // A named seed makes the CLI compute the projection hash for the extended pack.
  await playWorld(
    ["--pack", "sample", "--grant-player-move-object", "--seed", "showcase", "--spend-cap", "1.50"],
    {
      ...env,
      VERCEL_AI_GATEWAY_API_KEY: crypto.randomUUID(),
      NODE_OPTIONS: `${env.NODE_OPTIONS} --import="${provider}"`,
    },
  );

  async function startWorld(args: string[], environment: NodeJS.ProcessEnv) {
    const world = spawn(
      process.execPath,
      ["node_modules/.bin/clockgrove", "world", "dev", ...args, "--port", "0"],
      { cwd: scratch, env: environment, timeout: options.timeout },
    );
    const exited = once(world, "close");
    let logs = "";
    world.stderr.setEncoding("utf8").on("data", (text) => {
      logs += text;
    });
    const stop = async () => {
      world.kill("SIGTERM");
      await exited;
      return world.exitCode;
    };
    try {
      const lines = createInterface({ input: world.stdout });
      const { value } = await lines[Symbol.asyncIterator]().next();
      if (!value) throw new Error(`World exited before ready: ${logs}`);
      return { value: value as string, logs: () => logs, stop };
    } catch (error) {
      await stop();
      throw error;
    }
  }

  async function playWorld(args: string[], environment: NodeJS.ProcessEnv) {
    const { value, logs, stop } = await startWorld(
      [...args, "--scenario", "showcase"],
      environment,
    );
    let code: number | null;
    try {
      const ready = JSON.parse(value);
      const edited = args.includes("--pack");
      const read = await inspection(value);
      const game = Promise.resolve().then(async () => {
        if (!edited) return;
        const result = await runClient(playGame, value);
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
        for (const role of ["author", "guide", "investigator"]) {
          if (edited) {
            expect(ready[role] === undefined, role).toBe(true);
          } else {
            expect(ready[role]?.principalId).toBe(`principal-product-${role}`);
            expect(typeof ready[role].credential).toBe("string");
            expect(ready[role].credential.length).toBeGreaterThan(0);
          }
        }
        const result = JSON.parse(await runClient(edited ? playWithMove : play, value));
        expect(result).toMatchObject({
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
        if (!edited) return;
        const { tenantId, worldId, timelineId } = ready.scope;
        const grants = logs()
          .split("\n")
          .filter((line) => line.includes("clockgrove.local.grant"));
        expect(grants.map((line) => JSON.parse(line))).toEqual([
          {
            event: "clockgrove.local.grant",
            owner: "principal-runtime",
            grantee: "principal-player",
            scope: { tenantId, worldId, timelineId },
            spaces: ready.spaces,
            grant: "runtime:world-move-object",
          },
        ]);
        expect(result).toMatchObject({
          denied: { status: "denied", reasonCode: "runtime-grant-missing" },
          move: { status: "committed", commandId: "settle", eventCount: 1 },
          initial: { coordinates: ["15000", "8000"] },
          revision: result.move.revision,
          pose: { frameId: "frame-grove", frameVersion: 1, coordinates: ["12500", "11000"] },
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
        const sample = {
          answer,
          model: "scripted/wake-triage",
          tokens: { inputTokens: 11, outputTokens: 2 },
          costMicrousd: 12,
          latencyMs: expect.any(Number),
        };
        const { funded, compared, topped, overBudget, ungranted } = JSON.parse(
          await runClient(rerun, JSON.stringify({ ...ready, callId: calls[0].callId })),
        );
        expect(funded).toEqual({ status: "ok", limitMicrousd: 48 });
        expect(compared).toMatchObject({ feature, callId: calls[0].callId });
        expect(compared.variants.map(({ variant }: { variant: object }) => variant)).toEqual([
          {},
          { system: alternateSystem },
        ]);
        for (const { answer: outcome } of compared.variants) {
          expect(outcome).toMatchObject({
            status: "ok",
            original: sample,
            reruns: [
              { ...sample, alias },
              { ...sample, alias },
            ],
          });
          expect(outcome.frequencies).toEqual({ [calls[0].text.answer.label]: 2 });
          expect(outcome.namedFrequencies).toEqual({});
        }
        // The previous 48 microdollars remain charged, leaving one less than a sample.
        expect(topped).toEqual({ status: "ok", limitMicrousd: 59 });
        expect(overBudget.variants).toEqual([
          { variant: {}, answer: { status: "refused", code: "budget_refused" } },
        ]);
        expect(ungranted.variants).toEqual([
          { variant: {}, answer: { status: "refused", code: "authorization_refused" } },
        ]);
        expect(await read("world_journal", { schemaVersion: 1, ...ready.scope })).toEqual(journal);
        const settled = journal.events.find(
          (row: { type: string }) => row.type === "object.settled",
        );
        expect(settled).toMatchObject({ commandId: "settle", eventId: expect.any(String) });
        expect(await read("event_why", { ...scope, eventId: settled.eventId })).toMatchObject({
          commandId: "settle",
          receiptStatus: "committed",
          grounding: { citations: [{ kind: "journal_event", eventId: settled.eventId }] },
        });
        const event = journal.events.find((row: { type: string }) => row.type === "WorldReady");
        expect(event).toMatchObject({
          eventId: expect.any(String),
          commandId: expect.any(String),
        });
        expect(await read("event_why", { ...scope, eventId: event.eventId })).toMatchObject({
          commandId: event.commandId,
        });
      });
      for (const visit of await Promise.allSettled([showcase, game])) {
        if (visit.status === "rejected") throw visit.reason;
      }
    } finally {
      code = await stop();
    }
    expect(code, logs()).toBe(0);
  }
});
