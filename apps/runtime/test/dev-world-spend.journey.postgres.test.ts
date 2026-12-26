// test-tier: 2
// test-seconds: 25
// test-claim: A local world refuses uncapped paid play and shares one cent across real actor turns,
//   including unknown usage.
// test-reason: Nightly developer command journey provisions a disposable PostgreSQL cluster and
//   Worker with a loopback gateway.

import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  AiSdkDecisionAdapter,
  createModelGateway,
  decisionAlias,
  InMemoryModelBudget,
  installLocalSpend,
} from "@clockgrove/model-gateway";
import { expect, it, vi } from "vitest";
import { caveDecisions } from "../local/cave-decisions.js";
import { hintDecisions, refereeDecisions } from "../local/referee-decisions.js";
import { localSpend } from "../local/spend.js";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { FIXTURE_PACK } from "../local/world-pack.js";

const key = crypto.randomUUID();

it("refuses a keyed world without a spend cap before launching it", () => {
  const result = spawnSync(process.execPath, ["scripts/dev-world.mjs"], {
    cwd: resolve(import.meta.dirname, "../../.."),
    env: { ...process.env, VERCEL_AI_GATEWAY_API_KEY: key },
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr.split("\n")[0]).toContain("--spend-cap");
  expect(result.stderr).not.toContain(key);
});

it("keeps the key out of child process diagnostics on a failed launch", async () => {
  const pack = await mkdtemp(join(tmpdir(), "invalid-pack-"));
  try {
    await writeFile(join(pack, "manifest.json"), "{}");
    const result = spawnSync(
      process.execPath,
      ["scripts/dev-world.mjs", "--pack", pack, "--spend-cap", "0.01"],
      {
        cwd: resolve(import.meta.dirname, "../../.."),
        env: { ...process.env, NODE_DEBUG: "child_process", VERCEL_AI_GATEWAY_API_KEY: key },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr.includes("CHILD_PROCESS")).toBe(true);
    expect((result.stdout + result.stderr).includes(key)).toBe(false);
  } finally {
    await rm(pack, { recursive: true, force: true });
  }
});

it("charges known usage and unknown cost to one cent, then continues play without gateway traffic", async () => {
  const requests: boolean[] = [];
  const gateway = createServer((req, res) => {
    req.resume();
    requests.push(req.headers.authorization === `Bearer ${key}`);
    const known = requests.length < 3;
    const parts = [
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: '{"reply":[{"text":"Hello."}],"command":null}' },
      { type: "text-end", id: "t" },
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
          outputTokens: known ? { total: 50, text: 50, reasoning: 0 } : {},
        },
      },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(parts.map((part) => `data: ${JSON.stringify(part)}\n\n`).join(""));
  });
  const pack = await mkdtemp(join(tmpdir(), "spend-pack-"));
  const stop = Promise.withResolvers<void>();
  const logs: string[] = [];
  let running: Promise<void> | undefined;
  try {
    gateway.listen(0, "127.0.0.1");
    await once(gateway, "listening");
    const address = gateway.address();
    if (!address || typeof address === "string") throw new Error("missing HTTP port");
    await cp(FIXTURE_PACK, pack, { recursive: true });
    const file = join(pack, "runtime.json");
    const config = JSON.parse(await readFile(file, "utf8"));
    // The pack quotes one microdollar for a reply the loopback gateway reserves 5,000 for.
    for (const alias of config.model.aliases) {
      alias.maxOutputTokens = 100;
      alias.routes = [{ ...alias.routes[0], priceUsdPerMTok: { input: 0, output: 0.01 } }];
    }
    await writeFile(file, JSON.stringify(config));
    vi.stubEnv("VERCEL_AI_GATEWAY_API_KEY", key);
    const ready = Promise.withResolvers<LocalWorldReady>();
    running = runLocalWorld(
      {
        pack,
        port: 0,
        sessionMs: 60_000,
        gatewayOrigin: `http://127.0.0.1:${address.port}`,
        spendCapMicrousd: 10_000,
        onRuntimeLog: (line) => logs.push(line),
      },
      ready.resolve,
      stop.promise,
    );
    const world = await Promise.race([ready.promise, running]);
    if (!world) throw new Error("world stopped before ready");
    expect(world.spendCapMicrousd).toBe(10_000);
    const headers = {
      authorization: `Bearer ${world.owner.credential}`,
      "content-type": "application/json",
    };
    const spend = `${world.origin}/v1/runtime/spend`;
    expect(
      (await fetch(spend, { headers: { authorization: `Bearer ${world.player.credential}` } }))
        .status,
    ).toBe(403);
    const post = async (path: string, body: object) => {
      const result = await fetch(`${world.origin}/v1/runtime/${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ version: 1, ...world.scope, ...body }),
      });
      const json = await result.json();
      expect(result.status, JSON.stringify(json)).toBe(200);
      return json;
    };
    const { sessionId } = (await post("conversations/create", { actorId: "fixture.keeper" })) as {
      sessionId: string;
    };
    for (const [turn, spentMicrousd] of [2500, 5000, 10000, 10000].entries()) {
      const receipt = await post("talk", { sessionId, messageId: `spend-${turn}`, text: "Hello" });
      expect(receipt).toMatchObject({ type: "private_caretaker_talk" });
      // The judge of each reply would reserve more than the cap, so it is refused with no request
      // and what the model phrased is not sent.
      if (turn < 3) expect(receipt).toMatchObject({ reply: { text: "I don't know." } });
      expect(JSON.stringify(receipt)).not.toContain(key);
      expect(await (await fetch(spend, { headers })).json()).toEqual({
        capMicrousd: 10_000,
        spentMicrousd,
        refusedCalls: turn + 1,
        code: "spend-cap-reached",
      });
    }
    expect(requests).toEqual([true, true, true]);
    expect(JSON.stringify([world, logs])).not.toContain(key);
  } finally {
    stop.resolve();
    vi.unstubAllEnvs();
    gateway.close();
    try {
      await running;
    } finally {
      await rm(pack, { recursive: true, force: true });
    }
  }
});

it("asks the priced decision model for a cave choice, a hint and a player's own words", async () => {
  const asked: (string | null)[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const sent = await new Response(init.body).text();
    asked.push(new Headers(init.headers).get("ai-model-id"));
    // The first option is certain, whatever the question lists.
    const labels = Object.keys(JSON.parse(sent).questions.q.criteria);
    return Response.json({
      answers: {
        q: {
          type: "choice",
          choice: labels[0],
          probabilities: Object.fromEntries(labels.map((label, index) => [label, index ? 0 : 1])),
        },
      },
      usage: { inputTokens: 1000, outputTokens: 1 },
    });
  });
  try {
    const scope = { tenantId: "t", worldId: "w" };
    const spend = localSpend(key, 100_000, "owner");
    const option = (name: string) => ({ key: name, description: name });
    await caveDecisions(
      scope,
      spend,
      100_000,
    )(
      { pointId: "p", actorId: "a", options: ["none", "go"].map(option), fallback: "none" },
      { visitor: "Ada", perceived: [] },
    );
    await hintDecisions(
      scope,
      spend,
      100_000,
    )({ key: "k", text: "Look up.", seen: [], unseen: [] });
    expect(
      await refereeDecisions(
        scope,
        spend,
        100_000,
      )({
        action: "Sing.",
        conditions: [],
        scene: { things: [], people: [], exits: [] },
        offers: [{ kind: "act", act: { kind: "wait" } }],
      }),
    ).toEqual({ kind: "none" });
    expect(asked).toEqual(Array(3).fill("perplexity/pplx-decider-v1.3"));
  } finally {
    vi.unstubAllGlobals();
  }
});

it("charges a fractional decision and refuses the next reservation before dispatch", async () => {
  let requests = 0;
  const server = createServer((req, res) => {
    req.resume();
    requests++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        answers: { q: { type: "choice", choice: "stay", probabilities: { stay: 1, leave: 0 } } },
        usage: { inputTokens: 10, outputTokens: 1 },
        providerMetadata: { gateway: { cost: "0.0000004" } },
      }),
    );
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing HTTP port");
    const spend = localSpend(key, 50, "owner", `http://127.0.0.1:${address.port}`);
    installLocalSpend({ fetch: spend });
    const models = createModelGateway({
      aliases: [],
      adapters: {},
      decisionAliases: [decisionAlias({ alias: "test", model: "fixture" })],
      decisionAdapters: { "vercel-ai-gateway": new AiSdkDecisionAdapter(() => "nonce") },
      budget: new InMemoryModelBudget(() => 5000),
      accounting: { record: () => undefined, recordDecision: () => undefined },
    });
    const decide = (callId: string) =>
      models.decide({
        alias: "test",
        callId,
        attribution: { tenantId: "t", worldId: "w", actorId: "resident" },
        state: "resting",
        question: { type: "choice", options: { stay: null, leave: null } },
        maxOutputTokens: 1,
      });
    expect((await decide("first")).status).toBe("completed");
    expect(await decide("second")).toMatchObject({ status: "failed", code: "spend-cap-reached" });
    const status = await spend(
      new Request("https://spend/status", { headers: { authorization: "Bearer owner" } }),
    );
    expect(await status.json()).toMatchObject({ spentMicrousd: 1, refusedCalls: 1 });
    expect(requests).toBe(1);
  } finally {
    installLocalSpend(undefined);
    server.close();
  }
});
