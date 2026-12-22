import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { lighthouseSource } from "../../simulator/test/fixtures/winnability.js";
import { installRuntime } from "./installed-runtime.js";

const sdk = createRequire(new URL("../../../apps/runtime/package.json", import.meta.url)).resolve(
  "@modelcontextprotocol/client",
);
const shared = [
  "join",
  "look",
  "go",
  "say",
  "attempt",
  "emote",
  "whisper",
  "wait",
  "retry",
  "open",
];
const ODD = "Juggle the lighthouse.";

// Only the players are scripted: each emits the world's real MCP answers in Claude Code's stream
// format, and none proceeds until every player of the run has started, so they must run at once.
const player = `#!/usr/bin/env node
import {createRequire} from "node:module";
import {execSync} from "node:child_process";
import {readdirSync, readFileSync, writeFileSync} from "node:fs";
import assert from "node:assert/strict";
const {Client, StreamableHTTPClientTransport} = createRequire(import.meta.url)(${JSON.stringify(sdk)});
const run = JSON.parse(readFileSync(new URL("run.json", import.meta.url), "utf8"));
const args = process.argv.slice(2);
const option = key => args[args.indexOf(key)+1];
const prompt = args.at(-1);
const odd = prompt.includes("odd actions");
assert(args.includes("--strict-mcp-config"));
assert.equal(option("--tools"), "");
assert.equal(option("--max-turns"), String(run.steps));
assert.deepEqual(args.slice(args.indexOf("--allowedTools")+1, args.indexOf("--")), run.tools);
// Claude Code runs the PostToolUse hooks of its --settings after each call; {"continue": false}
// ends the session with its result event.
const hooks = (JSON.parse(option("--settings")).hooks?.PostToolUse ?? []).flatMap(h => h.hooks);
assert.equal(hooks.length, 1);
const meet = async (stage, count) => {
  const dir = new URL(run.tag + "/", import.meta.url);
  writeFileSync(new URL(stage + "-" + process.pid, dir), "");
  for (const end = Date.now() + 10000; Date.now() < end; await new Promise(r => setTimeout(r, 50)))
    if (readdirSync(dir).filter(f => f.startsWith(stage + "-")).length >= count) return;
  throw new Error("players did not run at the same time");
};
await meet("start", run.players);
const client = new Client({name:"player", version:"1.0.0"});
await client.connect(new StreamableHTTPClientTransport(new URL(JSON.parse(option("--mcp-config")).mcpServers.world.url)));
let sequence = 0;
const usage = {input_tokens:10, cache_read_input_tokens:2, cache_creation_input_tokens:3, output_tokens:4};
const result = limited => console.log(JSON.stringify({type:"result", subtype: limited ? "error_max_turns" : "success", is_error: limited,
  total_cost_usd:0.25, usage}));
let mark;
async function call(name, input) {
  const id = String(++sequence);
  console.log(JSON.stringify({type:"assistant",message:{model:"scripted-player",usage,content:[{type:"tool_use",name:"mcp__world__"+name,id,input}]}}));
  const {content, isError} = await client.callTool({name,arguments:input});
  console.log(JSON.stringify({type:"user",message:{content:[{type:"tool_result",tool_use_id:id,content,is_error:isError===true}]}}));
  if (mark) writeFileSync(new URL(run.tag + "/" + mark + "-" + process.pid, import.meta.url), "");
  const event = {hook_event_name:"PostToolUse", tool_name:"mcp__world__"+name, tool_input:input, tool_response:content};
  for (const {command} of hooks) {
    const out = execSync(command, {input: JSON.stringify(event), encoding: "utf8"});
    if (out && JSON.parse(out).continue === false) {
      result(false);
      await client.close();
      await new Promise(r => process.stdout.write("", r));
      process.exit(0);
    }
  }
  try { return JSON.parse(content[0].text); } catch { return content[0].text; }
}
let limited = false;
if (run.tools[0] === "mcp__world__shared_join") {
  const {token} = await call("shared_join", {});
  writeFileSync(new URL(run.tag + "/token-" + process.pid, import.meta.url), token);
  // A guest perceives only what happens after it joined: everyone joins before anyone speaks.
  await meet("joined", run.players);
  if (odd) {
    await call("shared_attempt", {token, text:${JSON.stringify(ODD)}});
    await call("shared_look", {token:"forged"});
  }
  if (prompt.includes("Find the pilot")) {
    // These arrive in the gallery first; their goal ends their sessions there.
    mark = "found";
    await call("shared_go", {token, exit:"north"});
  } else if (prompt.includes("Meet the others")) {
    await meet("found", 2);
    await call("shared_go", {token, exit:"north"});
  } else {
    // One hall player speaks aloud, the other emotes, so the report must tell the kinds apart.
    let first = true;
    try { writeFileSync(new URL(run.tag + "/hall-first", import.meta.url), "", {flag:"wx"}); } catch { first = false; }
    if (first) await call("shared_say", {token, text:"Anyone staying?"});
    else await call("shared_emote", {token, text:"waves."});
    await meet("said", 2);
    await call("shared_wait", {token});
    await call("shared_look", {token});
    await meet("looked", 2);
    await call("shared_go", {token, exit:"north"});
  }
  throw new Error("the goal hook did not end the session");
} else {
  const {gameId, token} = await call("start_game", {});
  writeFileSync(new URL(run.tag + "/token-" + process.pid, import.meta.url), token);
  await call("look", {gameId, token});
  if (odd) await call("act", {gameId, token, action:{kind:"attempt", text:${JSON.stringify(ODD)}}});
  if (prompt.includes("gallery")) {
    await call("act", {gameId, token, action:{kind:"move", exit:"north"}});
    throw new Error("the goal hook did not end the session");
  } else {
    await call("look", {gameId, token:"forged"});
    limited = true;
  }
}
await client.close();
result(limited);
if (limited) process.exitCode = 1;
`;

async function writePack(dir: string, broken: boolean) {
  const game = {
    points: [{ id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } }],
    win: { points: ["charts"] },
  };
  const { manifest, resources } = await lighthouseSource((policy) => ({
    ...policy,
    game,
    sharedGuests: true,
    ...(broken && { opening: "The Lamp burns overhead." }),
    // The lamp stands in the lantern room, out of sight of the hall that names it here.
    spaces: policy.spaces.map((space) =>
      broken && space.id === "beacon.hall"
        ? { ...space, description: `${space.description} The Lamp burns overhead.` }
        : space,
    ),
  }));
  if (broken) {
    // The visitor policy is known by its type, not its path.
    const entry = manifest.policies.find(
      (p: { path: string }) => p.path === "policies/visitors.json",
    );
    entry.path = "policies/guest-world.json";
    resources[entry.path] = resources["policies/visitors.json"]!;
    delete resources["policies/visitors.json"];
  }
  for (const [path, bytes] of Object.entries(resources)) {
    await mkdir(dirname(join(dir, "resources", path)), { recursive: true });
    await writeFile(join(dir, "resources", path), bytes);
  }
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
}

it("runs Claude Code players at once in a shared and a private world and checks what each was told", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "group-playtest-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  await Promise.all([writePack(join(cwd, "good"), false), writePack(join(cwd, "broken"), true)]);
  await writeFile(join(cwd, "claude"), player, { mode: 0o755 });
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const run = async (tag: string, pack: string, goals: unknown[], extra: string[]) => {
    const steps = tag === "shared" ? 7 : 5;
    const players = Number(extra[extra.indexOf("--players") + 1]);
    const names =
      tag === "shared" ? shared.map((n) => `shared_${n}`) : ["start_game", "look", "act"];
    const tools = names.map((name) => `mcp__world__${name}`);
    await mkdir(join(cwd, tag));
    await writeFile(join(cwd, "run.json"), JSON.stringify({ tag, players, steps, tools }));
    await writeFile(join(cwd, `${tag}.json`), JSON.stringify(goals));
    const args = ["world", "playtest", "--pack", pack, "--app", "claude-code"];
    args.push("--goals", `${tag}.json`, "--steps", String(steps), ...extra);
    const env = { ...options.env, PATH: `${cwd}:${postgres}:${process.env.PATH}` };
    const result = await promisify(execFile)(
      process.execPath,
      ["node_modules/.bin/clockgrove", ...args],
      { ...options, env: { ...env, XDG_STATE_HOME: cwd, VERCEL_AI_GATEWAY_API_KEY: "" } },
    ).catch((error) => error);
    const report = JSON.parse(
      await readFile(join(cwd, result.stdout.split("Report: ")[1].trim()), "utf8"),
    );
    const folder = join(cwd, "playtests", report.setId);
    const tokens = await Promise.all(
      (await readdir(join(cwd, tag)))
        .filter((f) => f.startsWith("token-"))
        .map((f) => readFile(join(cwd, tag, f), "utf8")),
    );
    expect(tokens).toHaveLength(players);
    expect((await readdir(folder)).sort()).toEqual(
      ["report.json", ...Array.from({ length: players }, (_, i) => `player-${i + 1}.jsonl`)].sort(),
    );
    for (const { player, transcript, toolCalls } of report.players) {
      const text = await readFile(join(folder, transcript), "utf8");
      const events = text
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      // Every call has its tool_use and tool_result event, then one result event.
      expect([player, events.length]).toEqual([player, 2 * toolCalls + 1]);
      expect(text).not.toMatch(/eyJ[\w-]+\.[\w-]+\.[\w-]+/u);
      for (const token of tokens) expect(text).not.toContain(token);
    }
    return { code: result.code ?? 0, stdout: result.stdout as string, report };
  };

  const goals = [
    { goal: "Meet the others in the chart gallery.", reach: { place: "beacon.gallery" } },
    { goal: "Find the pilot in the chart gallery.", reach: { place: "beacon.gallery" } },
    {
      goal: "Greet whoever stays in the hall, then join the others in the gallery.",
      reach: { place: "beacon.gallery" },
    },
  ];
  const together = await run("shared", "good", goals, ["--players", "6", "--shared"]);
  expect(together.report.violations).toEqual([]);
  expect(together.report).toMatchObject({ app: "claude-code", mode: "shared", steps: 7 });
  const cost = { tokens: { input: 15, output: 4 }, costMicrousd: 250000, model: "scripted-player" };
  const expected = goals.map(({ goal, reach }) => ({
    goal,
    reach,
    outcome: "reached",
    reached: true,
  }));
  const players = together.report.players;
  players.forEach(
    (p: { player: number; timeMs: number; personaId: string; failure: unknown }, i: number) => {
      expect(p).toMatchObject({ player: i + 1, odd: i === 0, ...expected[i % 3], ...cost });
      expect(p.failure).toBeNull();
      expect(p.personaId).toMatch(/^persona-guest-/u);
      expect(p.timeMs).toEqual(expect.any(Number));
    },
  );
  // Each session ends at the call that reaches its goal: nothing after it reaches the world.
  expect(players.map((p: { toolCalls: number }) => p.toolCalls)).toEqual([4, 2, 5, 2, 2, 5]);
  expect(players.map((p: { toolErrors: number }) => p.toolErrors)).toEqual([1, 0, 0, 0, 0, 0]);
  const attempt = players[0];
  expect(attempt).not.toHaveProperty("calls");
  for (const p of players) {
    const others = p.others.map((o: { player: number }) => o.player);
    expect(others.sort()).toEqual([1, 2, 3, 4, 5, 6].filter((k) => k !== p.player));
  }
  const other = (p: number, k: number) =>
    players[p - 1].others.find((o: { player: number }) => o.player === k);
  // Players 1 and 4 walked into the gallery after 2 and 5 had found it, and saw them there.
  for (const [p, k] of [
    [1, 2],
    [1, 5],
    [4, 2],
    [4, 5],
  ] as const) {
    expect(other(p, k).personaId).toBe(players[k - 1].personaId);
    expect(other(p, k).seenInCalls).toContain(players[p - 1].toolCalls);
  }
  // Players 3 and 6 stayed in the hall: each saw the other on its look and perceived its speech
  // with its kind.
  expect(other(3, 6).seenInCalls).toContain(4);
  expect(other(6, 3).seenInCalls).toContain(4);
  const [p3, p6] = [players[2].personaId, players[5].personaId];
  const heard = [...other(3, 6).perceived, ...other(6, 3).perceived].filter((line: string) =>
    /^\S+ (said|emoted): /u.test(line),
  );
  expect([
    [`${p6} said: Anyone staying?`, `${p3} emoted: waves.`],
    [`${p6} emoted: waves.`, `${p3} said: Anyone staying?`],
  ]).toContainEqual(heard);
  expect(together.stdout).toMatch(
    /^Player 1 \(goal 1, odd actions\): reached, 4 tool calls, 1 tool error, 19 tokens, \d+ s, \$0\.250000\n {2}saw Player 2 in \d+ calls?, \d+ perceptions?\n/u,
  );
  expect(together.stdout).toMatch(
    /\nPlayer 6 \(goal 3\): reached, 5 tool calls, 0 tool errors, 19 tokens, \d+ s, \$0\.250000\n/u,
  );
  expect(together.stdout).not.toContain("Violation:");
  expect(together.code).toBe(0);

  // Privately a place is shown by its position in the pack, and a move's answer by its look.
  const apartGoals = [
    { goal: "Win by reaching the chart gallery.", reach: { won: true } },
    { goal: "Walk to the chart gallery.", reach: { place: "beacon.gallery" } },
    { goal: "Stall in the hall.", reach: { place: "beacon.store" } },
  ];
  const apart = await run("private", "broken", apartGoals, ["--players", "3"]);
  expect(apart.report).toMatchObject({ mode: "private", steps: 5 });
  const [odd, walked, limited] = apart.report.players;
  expect(odd).toMatchObject({ odd: true, outcome: "reached", reached: true, toolCalls: 4 });
  expect(walked).toMatchObject({ odd: false, outcome: "reached", reached: true, toolCalls: 3 });
  expect(walked.reach).toEqual({ place: "beacon.gallery" });
  expect(limited).toMatchObject({ odd: false, outcome: "step-limit", reached: false });
  expect(limited).toMatchObject({ toolCalls: 3, toolErrors: 1, failure: null, personaId: null });
  for (const v of apart.report.violations) {
    expect(v).toMatchObject({ id: "beacon.lamp", name: "Lamp" });
    expect(v.runId).toBe(apart.report.players[v.player - 1].runId);
    expect(apart.stdout).toContain(
      `Violation: player ${v.player} run ${v.runId} call ${v.call} (${v.tool}) named beacon.lamp "Lamp" in ${v.field}\n`,
    );
  }
  // The opening start_game gives, and the hall's description on a look, name the unseen Lamp;
  // the broken pack keeps its visitor policy at another path.
  for (const player of [1, 2, 3])
    expect(apart.report.violations).toContainEqual(
      expect.objectContaining({ player, call: 1, tool: "start_game", field: "opening" }),
    );
  expect(apart.report.violations).toContainEqual(
    expect.objectContaining({ player: 3, call: 2, tool: "look", field: "answer.look.description" }),
  );
  expect(apart.code).toBe(1);
});

it("checks names at a sentence's end and knows a private guest as itself", async () => {
  const { checkPerception } = (await import(
    new URL("../src/perception-check.mjs", import.meta.url).href
  )) as { checkPerception: (input: unknown) => unknown[] };
  const vocabulary = [
    { id: "beacon.master", name: "Keeper" },
    { id: "beacon.hall", name: "Lighthouse hall" },
  ];
  const answer = (text: string) => ({ guestId: "guest-7", observation: text });
  const players = [
    {
      player: 1,
      runId: "run-1",
      personaId: null,
      calls: [
        {
          name: "look",
          answer: { people: [{ id: "guest-7", name: "you" }], place: { id: "beacon.hall" } },
        },
        { name: "act", answer: answer("You carry nothing.") },
        { name: "act", answer: answer("You can see beacon.master.") },
        { name: "act", answer: answer("A beacon.master.kind stands here.") },
      ],
    },
  ];
  expect(checkPerception({ vocabulary, players })).toEqual([
    {
      player: 1,
      runId: "run-1",
      call: 3,
      tool: "act",
      id: "beacon.master",
      name: "Keeper",
      field: "observation",
    },
  ]);
});
