import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { caveFixture } from "../../simulator/test/cave-fixture.js";
import { installRuntime, installToolchain } from "./installed-runtime.js";

const sdk = createRequire(new URL("../../../apps/runtime/package.json", import.meta.url)).resolve(
  "@modelcontextprotocol/client",
);
const route = [
  { kind: "pickup", objectId: "cave.key" },
  { kind: "move", exit: "mouth" },
  { kind: "pickup", objectId: "cave.stone" },
  { kind: "move", exit: "hut" },
  { kind: "deposit", objectId: "cave.stone" },
];

const acts = route.map((step) =>
  step.kind === "move"
    ? { kind: "go", exit: step.exit }
    : { kind: "carry", act: step.kind === "deposit" ? "drop" : step.kind, thingId: step.objectId },
);
// Only the player is scripted. Emit the SDK's actual MCP content in Claude Code's stream format.
const player = `#!/usr/bin/env node
import {createRequire} from "node:module";
import {existsSync, writeFileSync} from "node:fs";
import assert from "node:assert/strict";
const {Client, StreamableHTTPClientTransport} = createRequire(import.meta.url)(${JSON.stringify(sdk)});
const args = process.argv.slice(2);
const option = key => args[args.indexOf(key)+1];
assert(args.includes("--print") && args.includes("--strict-mcp-config") && args.includes("--no-session-persistence"));
assert.equal(option("--tools"), "");
assert.deepEqual(args.slice(args.indexOf("--allowedTools")+1, args.indexOf("--")), ["mcp__world__play_start","mcp__world__play_look","mcp__world__play_act","mcp__world__play_games"]);
assert.equal(option("--output-format"), "stream-json");
const {world} = JSON.parse(option("--mcp-config")).mcpServers;
const url = new URL(world.url);
assert.equal(url.pathname, "/mcp");
assert.deepEqual(Object.keys(world).sort(), ["type","url"]);
writeFileSync("memory", "played", {flag:"wx"});
const marker = new URL("played",import.meta.url);
const win = !existsSync(marker);
writeFileSync(marker, "");
const client = new Client({name:"player", version:"1.0.0"});
await client.connect(new StreamableHTTPClientTransport(url));
let sequence = 0;
async function call(name,input) {
  const id = String(++sequence);
  console.log(JSON.stringify({type:"assistant",message:{model:"scripted-player", content:[{type:"tool_use",name:"mcp__world__"+name,id,input}]}}));
  const {content} = await client.callTool({name,arguments:input});
  console.log(JSON.stringify({type:"user",message:{content:[{type:"tool_result",tool_use_id:id,content}]}}));
  return JSON.parse(content[0].text);
}
const {token} = await call("play_start",{entry:"one"});
await call("play_look",{token:"a"});
await call("play_look",{token});
if(win) for(const action of ${JSON.stringify(acts)}) {
  await call("play_act",{token,action});
  await call("play_games",{token});
} else {
  const second = await call("play_start",{entry:"one"});
  await call("play_games",{token:second.token});
}
await client.close();
if (win) process.exitCode = 1;
else console.log(JSON.stringify({type:"result",subtype:"success",result:"I won!",
  total_cost_usd:0.1234567, usage:{input_tokens:10,cache_read_input_tokens:2,cache_creation_input_tokens:3,output_tokens:4}}));
`;

it("records isolated guest cave runs through the installed CLI and fails when none wins", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "playtest-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  const { manifest, resources } = await caveFixture();
  for (const [path, bytes] of Object.entries(resources)) {
    const file = join(cwd, "cave/resources", path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  await writeFile(join(cwd, "cave/manifest.json"), JSON.stringify(manifest));
  await writeFile(join(cwd, "claude"), player, { mode: 0o755 });
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const run = (...extra: string[]) =>
    promisify(execFile)(
      process.execPath,
      [
        "node_modules/.bin/clockgrove",
        "world",
        "playtest",
        "--pack",
        "cave",
        "--app",
        "claude-code",
        ...extra,
      ],
      {
        ...options,
        env: {
          ...options.env,
          PATH: `${cwd}:${postgres}:${process.env.PATH}`,
          XDG_STATE_HOME: cwd,
          VERCEL_AI_GATEWAY_API_KEY: "",
        },
      },
    );
  expect((await run("--runs", "2")).stdout).toBe(
    "Run 1: won, score 1/1, 5 action calls\nRun 2: played without winning, score 0/1, 0 action calls\n",
  );
  await expect(run()).rejects.toMatchObject({
    code: 1,
    stdout: "Run 1: played without winning, score 0/1, 0 action calls\n",
  });
  const folder = join(cwd, "playtests");
  const files = await readdir(folder);
  expect(files).toHaveLength(3);
  const version = JSON.parse(
    await readFile(join(cwd, "node_modules/clockgrove/package.json"), "utf8"),
  ).version;
  const games = new Map();
  const sets = new Map<string, number>();
  for (const file of files) {
    expect(file).toMatch(/\.json$/u);
    const text = await readFile(join(folder, file), "utf8");
    expect(text).not.toMatch(/cgg_[\w-]{32}|eyJ[\w-]+\.[\w-]+\.[\w-]+/u);
    const record = JSON.parse(text);
    if (record.won) {
      await promisify(execFile)(
        process.execPath,
        [
          "node_modules/.bin/clockgrove",
          "world",
          "playtest",
          "save",
          "--pack",
          "cave",
          "--record",
          join(folder, file),
          "--name",
          "stone",
        ],
        options,
      );
      const { steps } = JSON.parse(
        await readFile(join(cwd, "cave/playtest-goldens/stone.json"), "utf8"),
      );
      expect(steps.map((step: { action: { kind: string } }) => step.action.kind)).toEqual([
        "pickup",
        "move",
        "pickup",
        "move",
        "drop",
      ]);
      expect(steps.at(-1)).toMatchObject({
        action: { objectId: { name: "singing stone", carried: true } },
        outcome: "won",
        state: { place: "hut", carried: ["key"], score: 1 },
      });
    }
    games.set(record.calls[0].answer.world.worldId, record.won);
    expect(record.setId).toEqual(expect.any(String));
    sets.set(record.setId, (sets.get(record.setId) ?? 0) + 1);
    const world = {
      calls: 0,
      knownCostMicrousd: 0,
      unknownCalls: 0,
      lowerBound: false,
      inputTokens: 0,
      outputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      reasoningTokens: 0,
    };
    const gameIds = [record.calls[0].answer.world.worldId];
    if (!record.won) {
      const second = record.calls[3].answer.world.worldId;
      expect(second).toEqual(expect.any(String));
      expect(second).not.toBe(gameIds[0]);
      gameIds.push(second);
    }
    expect(record.games).toEqual(gameIds.map((gameId) => ({ gameId, world })));
    expect(record).toMatchObject({
      gameId: record.calls[0].answer.world.worldId,
      costs: {
        agent: record.won
          ? null
          : {
              calls: 1,
              knownCostMicrousd: 123457,
              unknownCalls: 0,
              inputTokens: 15,
              outputTokens: 4,
            },
        world,
        judges: [],
      },
    });
    expect(record).toMatchObject({
      app: "claude-code",
      model: "scripted-player",
      harnessCompleted: !record.won,
      pack: { id: manifest.id, version: manifest.version },
      toolchainVersion: version,
      maximumScore: 1,
      actions: record.won ? 5 : 0,
      score: record.won ? 1 : 0,
      calls: [
        { name: "play_start", answer: { look: { place: { id: "cave.hut" } } } },
        { name: "play_look", input: { token: "[redacted]" }, answer: { ok: false } },
        { name: "play_look", answer: { look: { place: { name: "hut" } } } },
        ...(record.won
          ? acts.flatMap((action, i) => [
              { name: "play_act", input: { action }, answer: { outcome: { status: "committed" } } },
              {
                name: "play_games",
                answer:
                  i === 4
                    ? { ended: [{ players: [{ you: true, result: "win", score: 1 }] }] }
                    : { playing: [{ players: [{ you: true, score: 0 }] }] },
              },
            ])
          : [
              { name: "play_start", answer: { look: { place: { id: "cave.hut" } } } },
              { name: "play_games", answer: { playing: [{ players: [{ you: true, score: 0 }] }] } },
            ]),
      ],
    });
  }
  expect([...sets.values()].sort()).toEqual([1, 2]);
  expect([...games.values()].sort()).toEqual([false, false, true]);
});

it("prints exact agent, world and judge totals for a saved two-run set offline", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "playtest-cost-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  await installToolchain(cwd);
  const folder = join(cwd, "playtests");
  await mkdir(folder);
  const total = { calls: 1, unknownCalls: 0, inputTokens: 3, outputTokens: 2 };
  await writeFile(
    join(folder, "a.json"),
    JSON.stringify({
      setId: "sample",
      runId: "a",
      gameId: "first",
      costs: {
        agent: { ...total, knownCostMicrousd: 120000, inputTokens: 8 },
        world: { ...total, knownCostMicrousd: 3456 },
        judges: [
          { ...total, knownCostMicrousd: 100 },
          { ...total, knownCostMicrousd: 200 },
        ],
      },
    }),
  );
  await writeFile(
    join(folder, "b.json"),
    JSON.stringify({
      setId: "sample",
      runId: "b",
      gameId: "second",
      costs: {
        agent: { ...total, knownCostMicrousd: 0, unknownCalls: 1 },
        world: { ...total, knownCostMicrousd: 500 },
        judges: [],
      },
    }),
  );
  await writeFile(
    join(folder, "c.json"),
    JSON.stringify({
      setId: "multiple",
      runId: "c",
      gameId: "one",
      games: [
        { gameId: "one", world: { ...total, knownCostMicrousd: 1000 } },
        { gameId: "two", world: { ...total, knownCostMicrousd: 2000 } },
      ],
      costs: {
        agent: { ...total, knownCostMicrousd: 4000 },
        world: { ...total, knownCostMicrousd: 1000 },
        judges: [{ ...total, knownCostMicrousd: 8000 }],
      },
    }),
  );
  const report = (set: string) =>
    promisify(execFile)(
      process.execPath,
      ["node_modules/.bin/clockgrove", "world", "playtest", "cost", "--set", set],
      { cwd },
    );
  expect((await report("sample")).stdout).toBe(
    [
      "Scope\tAgent\tTokens\tWorld\tTokens\tJudges\tTokens\tTotal\tTokens",
      "set sample\tat least $0.120000\t15\t$0.003956\t10\t$0.000300\t10\tat least $0.124256\t35",
      "run a\t$0.120000\t10\t$0.003456\t5\t$0.000300\t10\t$0.123756\t25",
      "run b\tunknown\t5\t$0.000500\t5\t$0.000000\t0\tat least $0.000500\t10",
      "game first\t$0.120000\t10\t$0.003456\t5\t$0.000300\t10\t$0.123756\t25",
      "game second\tunknown\t5\t$0.000500\t5\t$0.000000\t0\tat least $0.000500\t10",
      "",
    ].join("\n"),
  );
  expect((await report("multiple")).stdout).toBe(
    [
      "Scope\tAgent\tTokens\tWorld\tTokens\tJudges\tTokens\tTotal\tTokens",
      "set multiple\t$0.004000\t5\t$0.003000\t10\t$0.008000\t5\t$0.015000\t20",
      "run c\t$0.004000\t5\t$0.003000\t10\t$0.008000\t5\t$0.015000\t20",
      "game one\tunknown\tunknown\t$0.001000\t5\tunknown\tunknown\tat least $0.001000\tat least 5",
      "game two\tunknown\tunknown\t$0.002000\t5\tunknown\tunknown\tat least $0.002000\tat least 5",
      "",
    ].join("\n"),
  );
});
