import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { caveFixture } from "../../simulator/test/cave-fixture.js";
import { installRuntime } from "./installed-runtime.js";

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
assert.deepEqual(args.slice(args.indexOf("--allowedTools")+1, args.indexOf("--")), ["mcp__world__start_game","mcp__world__look","mcp__world__act"]);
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
const {gameId,token} = await call("start_game",{});
await call("look",{gameId,token:"a"});
await call("look",{gameId,token});
if(win) for(const action of ${JSON.stringify(route)}) await call("act",{gameId,token,action});
await client.close();
if (win) process.exitCode = 1;
else console.log(JSON.stringify({type:"result",subtype:"success",result:"I won!"}));
`;

it("records isolated guest cave runs through the installed CLI and fails when none wins", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "playtest-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  const {
    source: { manifest, resources },
  } = await caveFixture();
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
    "Run 1: won, score 1/1, 5 action calls\nRun 2: not won, score 0/1, 0 action calls\n",
  );
  await expect(run()).rejects.toMatchObject({
    code: 1,
    stdout: "Run 1: not won, score 0/1, 0 action calls\n",
  });
  const folder = join(cwd, "playtests");
  const files = await readdir(folder);
  expect(files).toHaveLength(3);
  const version = JSON.parse(
    await readFile(join(cwd, "node_modules/clockgrove/package.json"), "utf8"),
  ).version;
  const games = new Map();
  for (const file of files) {
    expect(file).toMatch(/\.json$/u);
    const text = await readFile(join(folder, file), "utf8");
    expect(text).not.toMatch(/eyJ[\w-]+\.[\w-]+\.[\w-]+/u);
    const record = JSON.parse(text);
    games.set(record.calls[0].answer.gameId, record.won);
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
        { name: "start_game", answer: { answer: { outcome: "playing" } } },
        { name: "look", input: { token: "[redacted]" }, answer: { ok: false } },
        { name: "look", answer: { place: { name: "hut" } } },
        ...(record.won
          ? route.map((action, i) => ({
              name: "act",
              input: { action },
              answer: { outcome: i === 4 ? "won" : "playing" },
            }))
          : []),
      ],
    });
  }
  expect([...games.values()].sort()).toEqual([false, false, true]);
});
