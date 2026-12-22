import { execFile, execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { caveFixture } from "../../simulator/test/cave-fixture.js";
import { sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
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
const player = `#!/usr/bin/env node
import {createRequire} from "node:module";
const {Client, StreamableHTTPClientTransport} = createRequire(import.meta.url)(${JSON.stringify(sdk)});
const args = process.argv.slice(2);
const client = new Client({name:"player", version:"1.0.0"});
await client.connect(new StreamableHTTPClientTransport(new URL(JSON.parse(args[args.indexOf("--mcp-config")+1]).mcpServers.world.url)));
let id = 0;
async function call(name,input) {
  console.log(JSON.stringify({type:"assistant",message:{model:"scripted-player", content:[{type:"tool_use",name:"mcp__world__"+name,id:String(++id),input}]}}));
  const {content} = await client.callTool({name,arguments:input});
  console.log(JSON.stringify({type:"user",message:{content:[{type:"tool_result",tool_use_id:String(id),content}]}}));
  return JSON.parse(content[0].text);
}
const {gameId,token} = await call("start_game",{});
await call("look",{gameId,token});
for (const action of ${JSON.stringify(route)}) await call("act",{gameId,token,action});
await client.close();
console.log(JSON.stringify({type:"result",subtype:"success",result:"I won!",total_cost_usd:0,usage:{input_tokens:1,output_tokens:1}}));
`;

it("saves a won cave playtest as a golden, replays it and names the step a broken pack fails at", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "playtest-golden-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  const {
    source: { manifest, resources },
  } = await caveFixture();
  const writePack = async (pack: string) => {
    for (const [path, bytes] of Object.entries(resources)) {
      await mkdir(dirname(join(cwd, pack, "resources", path)), { recursive: true });
      await writeFile(join(cwd, pack, "resources", path), bytes);
    }
    await writeFile(join(cwd, pack, "manifest.json"), JSON.stringify(manifest));
  };
  await writePack("cave");
  await writeFile(join(cwd, "claude"), player, { mode: 0o755 });
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const env = { ...options.env, PATH: `${cwd}:${postgres}:${process.env.PATH}` };
  const clockgrove = (...args: string[]) =>
    promisify(execFile)(process.execPath, ["node_modules/.bin/clockgrove", "world", ...args], {
      ...options,
      env: { ...env, XDG_STATE_HOME: cwd, VERCEL_AI_GATEWAY_API_KEY: "" },
    });
  await clockgrove("playtest", "--pack", "cave", "--app", "claude-code");
  const [record] = await readdir(join(cwd, "playtests"));
  expect(
    (
      await clockgrove(
        "playtest",
        "save",
        "--pack",
        "cave",
        "--record",
        `playtests/${record}`,
        "--name",
        "cave-win",
      )
    ).stdout,
  ).toBe("Saved cave/playtest-goldens/cave-win.json\n");
  const text = await readFile(join(cwd, "cave/playtest-goldens/cave-win.json"), "utf8");
  const gameId = JSON.parse(await readFile(join(cwd, "playtests", record!), "utf8")).gameId;
  expect(text).not.toMatch(/eyJ|I won/u);
  expect(text).not.toContain(gameId);
  const state = (place: string, carried: string[], score = 0) => ({ place, carried, score });
  expect(JSON.parse(text)).toEqual({
    pack: { id: manifest.id, version: manifest.version },
    steps: [
      {
        action: { kind: "pickup", objectId: { name: "key" } },
        outcome: "playing",
        state: state("hut", ["key"]),
      },
      { action: route[1], outcome: "playing", state: state("mouth", ["key"]) },
      {
        action: { kind: "pickup", objectId: { name: "singing stone" } },
        outcome: "playing",
        state: state("mouth", ["key", "singing stone"]),
      },
      { action: route[3], outcome: "playing", state: state("hut", ["key", "singing stone"]) },
      {
        action: { kind: "deposit", objectId: { name: "singing stone" } },
        outcome: "won",
        state: state("hut", ["key"], 1),
      },
    ],
  });
  expect((await clockgrove("playtest", "replay", "--pack", "cave")).stdout).toBe(
    "cave-win: passed, 5 steps\n",
  );

  const path = "policies/visitors.json";
  const policy = JSON.parse(new TextDecoder().decode(resources[path]));
  const hut = policy.spaces.find((space: { id: string }) => space.id === "cave.hut");
  hut.exits = hut.exits.filter((exit: { name: string }) => exit.name !== "mouth");
  // A guard on a missing exit is invalid, so the hut's key guard goes with its exit.
  const { cave } = policy.game;
  cave.guards = cave.guards.filter((guard: { from: string }) => guard.from !== "cave.hut");
  resources[path] = new TextEncoder().encode(JSON.stringify(policy));
  manifest.policies.find((p: { path: string }) => p.path === path).sha256 = await sha256Hex(
    resources[path],
  );
  await writePack("broken");
  await cp(join(cwd, "cave/playtest-goldens"), join(cwd, "broken/playtest-goldens"), {
    recursive: true,
  });
  await expect(clockgrove("playtest", "replay", "--pack", "broken")).rejects.toMatchObject({
    code: 1,
    stderr: "",
    stdout: "cave-win: failed at step 2 (move): outcome expected playing, got no-exit\n",
  });
});
