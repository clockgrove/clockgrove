import { execFile, execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished, vi } from "vitest";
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
        action: { kind: "pickup", objectId: { name: "key", description: "key" } },
        outcome: "playing",
        state: state("hut", ["key"]),
      },
      { action: route[1], outcome: "playing", state: state("mouth", ["key"]) },
      {
        action: { kind: "pickup", objectId: { name: "singing stone", description: "stone" } },
        outcome: "playing",
        state: state("mouth", ["key", "singing stone"]),
      },
      { action: route[3], outcome: "playing", state: state("hut", ["key", "singing stone"]) },
      {
        action: {
          kind: "deposit",
          objectId: { name: "singing stone", description: "stone", carried: true },
        },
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

type Action = Record<string, unknown>;
// The toolchain's sources are untyped JavaScript, so the test names what it uses.
const golden: {
  goldenSteps: (record: unknown) => { action: Action }[] | null;
  resolve: (action: Action, look: unknown, player: string) => { action?: Action; problem?: string };
  replayGoldens: (args: string[]) => Promise<number>;
} = await import(new URL("../src/golden.mjs", import.meta.url).href);
const { goldenSteps, replayGoldens, resolve } = golden;

const state = { look: { name: "Hall" }, inventory: [], score: 0 };
const act = (gameId: string, action: object, answer: object = {}) => ({
  name: "act",
  input: { gameId, token: "secret", action },
  answer: { outcome: "playing", ...state, ...answer },
});

it("keeps only the winning game's actions, without the agent's words", () => {
  const steps = goldenSteps({
    won: true,
    calls: [
      {
        name: "start_game",
        answer: { gameId: "a", answer: { outcome: "playing", guestId: "p1" } },
      },
      act("a", { kind: "say", text: "my notes say north" }, { refusal: { code: "no-effect" } }),
      {
        name: "start_game",
        answer: { gameId: "b", answer: { outcome: "playing", guestId: "p2" } },
      },
      act(
        "b",
        { kind: "attempt", text: "I will lever it as my notes say" },
        {
          refusal: { code: "referee-off" },
        },
      ),
      act("b", { kind: "talk", characterId: "c9", topic: "my plan" }),
      act("b", { kind: "wait" }, { outcome: "won" }),
    ],
  });
  expect(steps!.map((step) => step.action)).toEqual([
    { kind: "attempt" },
    { kind: "talk", characterId: "c9" },
    { kind: "wait" },
  ]);
  expect(JSON.stringify(steps)).not.toMatch(/notes|plan|secret/u);
});

it("saves the player as itself and tells apart same-named things by description and carrying", () => {
  const brass = { id: "o1", name: "key", description: "a brass key" };
  const iron = { id: "o2", name: "key", description: "an iron key" };
  const steps = goldenSteps({
    won: true,
    calls: [
      {
        name: "start_game",
        answer: {
          gameId: "g",
          answer: { outcome: "playing", guestId: "me", look: { entities: [brass, iron] } },
        },
      },
      act("g", { kind: "status", characterId: "me" }),
      act("g", { kind: "pickup", objectId: "o2" }, { inventory: [iron] }),
      act("g", { kind: "drop", objectId: "o2" }, { outcome: "won" }),
    ],
  });
  expect(steps!.map((step) => step.action)).toEqual([
    { kind: "status", characterId: { self: true } },
    { kind: "pickup", objectId: { name: "key", description: "an iron key" } },
    { kind: "drop", objectId: { name: "key", description: "an iron key", carried: true } },
  ]);
  const look = {
    answer: {
      guestId: "you-2",
      inventory: [{ id: "n2", name: "key", description: "an iron key" }],
    },
    things: [
      { id: "n1", name: "key", description: "a brass key", carried: false },
      { id: "n3", name: "key", description: "an iron key", carried: false },
      { id: "n2", name: "key", description: "an iron key", carried: true },
    ],
    people: [{ id: "you-2", name: "you" }],
  };
  const [status, pickup, drop] = steps!.map((step) => resolve(step.action, look, "you-2").action);
  expect(status).toEqual({ kind: "status", characterId: "you-2" });
  expect(pickup).toEqual({ kind: "pickup", objectId: "n3" });
  expect(drop).toEqual({ kind: "drop", objectId: "n2" });
});

it("saves the later of two won games, and no game when the last answer did not win", () => {
  const start = (gameId: string) => ({
    name: "start_game",
    answer: { gameId, answer: { outcome: "playing", guestId: "me" } },
  });
  const calls = [
    start("a"),
    act("a", { kind: "move", exit: "north" }, { outcome: "won" }),
    start("b"),
    act("b", { kind: "move", exit: "south" }, { outcome: "won" }),
  ];
  expect(goldenSteps({ won: true, calls })?.map((step) => step.action)).toEqual([
    { kind: "move", exit: "south" },
  ]);
  expect(goldenSteps({ won: true, calls: [...calls, start("c")] })).toBeNull();
});

it("merges what each answer says of an id and fails a reference that matches two things", () => {
  const brass = { id: "o1", name: "key", description: "a brass key" };
  const iron = { id: "o2", name: "key", description: "an iron key" };
  const steps = goldenSteps({
    won: true,
    calls: [
      {
        name: "start_game",
        answer: { gameId: "g", answer: { outcome: "playing", look: { entities: [brass, iron] } } },
      },
      act("g", { kind: "look" }, { found: [{ id: "o2", name: "key" }] }),
      act("g", { kind: "pickup", objectId: "o2" }, { inventory: [{ id: "o2", name: "key" }] }),
      act("g", { kind: "wait" }, { outcome: "won", inventory: [] }),
    ],
  });
  expect(steps?.[1]?.action).toEqual({
    kind: "pickup",
    objectId: { name: "key", description: "an iron key" },
  });
  const look = {
    things: [
      { id: "n1", name: "key", description: "a brass key" },
      { id: "n2", name: "key", description: "an iron key" },
    ],
  };
  const pickup = steps![1]!.action;
  expect(resolve(pickup, look, "me").action).toEqual({ kind: "pickup", objectId: "n2" });
  const twins = { things: [look.things[1], { ...look.things[1], id: "n3" }] };
  expect(resolve(pickup, twins, "me")).toEqual({
    problem: '2 things match "key"; cannot tell which to act on',
  });
});

it("reads carrying only from an inventory list, never from an entry's own flag", () => {
  const key = { id: "o1", name: "key", description: "a key" };
  const steps = goldenSteps({
    won: true,
    calls: [
      { name: "start_game", answer: { gameId: "g", answer: { outcome: "playing" } } },
      act("g", { kind: "pickup", objectId: "o1" }, { inventory: [key] }),
      act(
        "g",
        { kind: "look" },
        { inventory: undefined, look: { entities: [{ ...key, carried: false }] } },
      ),
      act("g", { kind: "drop", objectId: "o1" }, { outcome: "won", inventory: [] }),
    ],
  });
  expect(steps?.[2]?.action).toEqual({
    kind: "drop",
    objectId: { name: "key", description: "a key", carried: true },
  });
  const look = {
    answer: { inventory: [{ id: "n2", name: "key", description: "a key" }] },
    things: [
      { id: "n1", name: "key", description: "a key", carried: true },
      { id: "n2", name: "key", description: "a key", carried: false },
    ],
  };
  expect(resolve(steps![2]!.action, look, "me").action).toEqual({ kind: "drop", objectId: "n2" });
});

it("fails the replay when one golden cannot be read", async () => {
  const pack = await mkdtemp(join(tmpdir(), "playtest-golden-record-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  await mkdir(join(pack, "playtest-goldens"));
  await writeFile(join(pack, "playtest-goldens/a.json"), JSON.stringify({ steps: [] }));
  await symlink(join(pack, "gone.json"), join(pack, "playtest-goldens/b.json"));
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => error.mockRestore());
  expect(await replayGoldens(["--pack", pack])).toBe(1);
  expect(error).toHaveBeenCalledWith(
    `Could not read the playtest golden ${join(pack, "playtest-goldens/b.json")}.`,
  );
});
