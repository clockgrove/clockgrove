import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { lighthouseGameSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { installRuntime } from "./installed-runtime.js";

const sdk = createRequire(new URL("../../../apps/runtime/package.json", import.meta.url)).resolve(
  "@modelcontextprotocol/client",
);
const lighthouse = fileURLToPath(
  new URL("../../../examples/world-packs/shared-lighthouse", import.meta.url),
);
const ODD = ["Juggle the lighthouse.", "Sing to the tide.", "Count the gulls aloud."];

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
const dir = new URL(run.tag + "/", import.meta.url);
const mark = stage => writeFileSync(new URL(stage + "-" + process.pid, dir), "");
const until = async (stage, count) => {
  for (const end = Date.now() + 10000; Date.now() < end; await new Promise(r => setTimeout(r, 50)))
    if (readdirSync(dir).filter(f => f.startsWith(stage + "-")).length >= count) return;
  throw new Error("players did not run at the same time");
};
const meet = (stage, count) => (mark(stage), until(stage, count));
await meet("start", run.players);
const client = new Client({name:"player", version:"1.0.0"});
await client.connect(new StreamableHTTPClientTransport(new URL(JSON.parse(option("--mcp-config")).mcpServers.world.url)));
let sequence = 0;
let after;
const usage = {input_tokens:10, cache_read_input_tokens:2, cache_creation_input_tokens:3, output_tokens:4};
const result = limited => console.log(JSON.stringify({type:"result", subtype: limited ? "error_max_turns" : "success", is_error: limited,
  total_cost_usd:0.25, usage}));
async function call(name, input) {
  const id = String(++sequence);
  console.log(JSON.stringify({type:"assistant",message:{model:"scripted-player",usage,content:[{type:"tool_use",name:"mcp__world__"+name,id,input}]}}));
  const {content, isError} = await client.callTool({name,arguments:input});
  console.log(JSON.stringify({type:"user",message:{content:[{type:"tool_result",tool_use_id:id,content,is_error:isError===true}]}}));
  after?.();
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
const stopped = () => { throw new Error("the goal hook did not end the session"); };
if (run.tools[0] === "mcp__world__play_join") {
  const {token} = await call("play_join", {});
  writeFileSync(new URL("token-" + process.pid, dir), token);
  // A guest perceives only what happens after it joined: everyone joins before anyone speaks.
  await meet("joined", run.players);
  if (odd) {
    for (const text of ${JSON.stringify(ODD)}) await call("play_act", {token, words:text});
    await call("play_look", {token:"forged"});
  }
  if (prompt.includes("Find the pilot")) {
    // These arrive in the gallery first; their goal ends their sessions there.
    after = () => mark("found");
    await call("play_act", {token,action:{kind:"go", exit:"north"}});
    stopped();
  } else if (prompt.includes("Meet the others")) {
    // These arrive and say nothing, so their goal to talk is never met and they end unreached.
    await until("found", 2);
    await call("play_act", {token,action:{kind:"go", exit:"north"}});
  } else {
    // One hall player speaks, the other emotes and answers; each then waits its one turn.
    let first = true;
    try { writeFileSync(new URL("hall-first", dir), "", {flag:"wx"}); } catch { first = false; }
    if (first) {
      await call("play_act", {token,action:{kind:"say", text:"Anyone staying?"}});
      mark("first-said");
      await until("second-said", 1);
    } else {
      await until("first-said", 1);
      await call("play_act", {token,action:{kind:"emote", text:"waves."}});
      await call("play_act", {token,action:{kind:"say", text:"I am staying."}});
      mark("second-said");
    }
    await call("play_act", {token,action:{kind:"wait"}});
    stopped();
  }
} else {
  const {token} = await call("play_start", {entry:"one"});
  writeFileSync(new URL("token-" + process.pid, dir), token);
  await call("play_look", {token});
  if (odd) for (const text of ${JSON.stringify(ODD)}) await call("play_act", {token, action:{kind:"attempt", text}});
  if (prompt.includes("gallery")) {
    await call("play_act", {token, action:{kind:"go", exit:"north"}});
    if (!odd) stopped();
    await call("play_games", {token});
  } else {
    await call("play_look", {token:"forged"});
    limited = true;
  }
}
await client.close();
result(limited);
if (limited) process.exitCode = 1;
`;

async function writeBrokenPack(dir: string) {
  const { manifest, resources } = await editVisitorPolicy(
    await lighthouseGameSource("gallery"),
    (policy) => ({
      ...policy,
      // The lamp stands in the lantern room, out of sight of the hall that names it here.
      spaces: policy.spaces.map((space) =>
        space.id === "beacon.hall"
          ? { ...space, description: `${space.description} The Lamp burns overhead.` }
          : space,
      ),
    }),
  );
  // The visitor policy is known by its type, not its path.
  const entry = manifest.policies.find(
    (p: { path: string }) => p.path === "policies/visitors.json",
  );
  entry.path = "policies/guest-world.json";
  resources[entry.path] = resources["policies/visitors.json"]!;
  delete resources["policies/visitors.json"];
  for (const [path, bytes] of Object.entries(resources)) {
    await mkdir(dirname(join(dir, "resources", path)), { recursive: true });
    await writeFile(join(dir, "resources", path), bytes);
  }
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
}

it("runs Claude Code players at once in a shared and a private world and checks each goal's parts", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "group-playtest-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  await writeBrokenPack(join(cwd, "broken"));
  await writeFile(join(cwd, "claude"), player, { mode: 0o755 });
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const run = async (tag: string, pack: string, goals: unknown[], extra: string[]) => {
    const steps = 7;
    const players = Number(extra[extra.indexOf("--players") + 1]);
    const names =
      tag === "shared"
        ? ["play_join", "play_look", "play_act", "play_games", "play_why"]
        : ["play_start", "play_look", "play_act", "play_games"];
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
    ).catch((error) => {
      // A perception violation still produces a report. Surface an earlier CLI failure directly.
      if (!error.stdout?.includes("Report: ")) throw error;
      return error;
    });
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
    const transcripts: string[] = [];
    for (const { player, transcript, toolCalls } of report.players) {
      const text = await readFile(join(folder, transcript), "utf8");
      transcripts.push(text);
      const events = text
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      // Every call has its tool_use and tool_result event, then one result event.
      expect([player, events.length]).toEqual([player, 2 * toolCalls + 1]);
      expect(text).not.toMatch(/cgg_[\w-]{32}|eyJ[\w-]+\.[\w-]+\.[\w-]+/u);
      for (const token of tokens) expect(text).not.toContain(token);
    }
    return { code: result.code ?? 0, stdout: result.stdout as string, report, transcripts };
  };

  const goals = [
    {
      goal: "Meet the others in the chart gallery and talk with them.",
      reach: { place: "beacon.upper" },
      talk: true,
    },
    { goal: "Find the pilot in the chart gallery.", reach: { place: "beacon.upper" } },
    { goal: "Greet whoever stays in the hall and talk with them.", talk: true, stay: 1 },
  ];
  const together = await run("shared", lighthouse, goals, ["--players", "6", "--shared"]);
  expect(together.report.violations).toEqual([]);
  expect(together.report).toMatchObject({ app: "claude-code", mode: "shared", steps: 7 });
  const cost = { tokens: { input: 15, output: 4 }, costMicrousd: 250000, model: "scripted-player" };
  const players = together.report.players;
  players.forEach(
    (p: { player: number; timeMs: number; personaId: string; failure: unknown }, i: number) => {
      const { goal, reach = null } = goals[i % 3]!;
      expect(p).toMatchObject({ player: i + 1, goal, reach, odd: i === 0, ...cost });
      expect(p.failure).toBeNull();
      expect(p.personaId).toMatch(/^persona-guest-/u);
      expect(p.timeMs).toEqual(expect.any(Number));
    },
  );
  const place = (call: number) => ({ part: "place", place: "beacon.upper", met: true, call });
  const unheard = { part: "talk", met: false, call: null };
  // Player 1 arrived and tried its odd actions, but never talked: arriving is not its whole goal.
  // Without a referee the world ruled on none of them.
  const unruled = { part: "odd", actions: 3, tried: 0, unruled: 3, met: false, call: null };
  expect(players[0]).toMatchObject({ outcome: "stopped", reached: false, toolCalls: 6 });
  expect(players[0].parts).toEqual([place(6), unheard, unruled]);
  expect(together.report).toMatchObject({ oddActionsNotRuled: 3, referee: null });
  expect(players[0].oddActions).toEqual(
    ODD.map((text, i) => ({
      call: i + 2,
      text,
      status: "refused",
      code: "referee-off",
      reply:
        "Free-form words are switched off in this world. Named actions still work; try one of the actions look lists.",
      ruled: false,
    })),
  );
  expect(players[3]).toMatchObject({ outcome: "stopped", reached: false, toolCalls: 2 });
  expect(players[3].parts).toEqual([place(2), unheard]);
  expect(players[3].oddActions).toEqual([]);
  for (const p of [players[1], players[4]]) {
    expect(p).toMatchObject({ outcome: "reached", reached: true, toolCalls: 2 });
    expect(p.parts).toEqual([place(2)]);
  }
  // The hall player that spoke first met both parts on its wait; the second on its own words,
  // then its wait.
  const talked = (call: number, wait: number) => [
    { part: "talk", met: true, call },
    { part: "stay", turns: 1, stayed: 1, met: true, call: wait },
  ];
  const [first, second] = [3, 6].sort(
    (a, b) => players[a - 1].toolCalls - players[b - 1].toolCalls,
  ) as [number, number];
  expect(players[first - 1]).toMatchObject({ outcome: "reached", reached: true, toolCalls: 3 });
  expect(players[first - 1].parts).toEqual(talked(3, 3));
  expect(players[second - 1]).toMatchObject({ outcome: "reached", reached: true, toolCalls: 4 });
  expect(players[second - 1].parts).toEqual(talked(3, 4));
  expect(players.map((p: { toolErrors: number }) => p.toolErrors)).toEqual([1, 0, 0, 0, 0, 0]);
  expect(players[0]).not.toHaveProperty("calls");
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
  // The hall players saw each other and perceived each other's words with their kind, and each
  // transcript holds what the other said.
  const [one, two] = [players[first - 1].personaId, players[second - 1].personaId];
  expect(other(first, second).seenInCalls).not.toEqual([]);
  expect(other(second, first).seenInCalls).not.toEqual([]);
  expect(other(first, second).perceived).toEqual(
    expect.arrayContaining([`${two} emoted: waves.`, `${two} said: I am staying.`]),
  );
  expect(other(second, first).perceived).toContain(`${one} said: Anyone staying?`);
  expect(together.transcripts[first - 1]).toContain("I am staying.");
  expect(together.transcripts[second - 1]).toContain("Anyone staying?");
  // The hall players were there when 2 and 5 went north, and perceived them going.
  for (const p of [first, second])
    for (const k of [2, 5])
      expect(other(p, k).perceived).toEqual(
        expect.arrayContaining([expect.stringMatching(/\b(joined|moved into|left)\b/u)]),
      );
  for (const p of [first, second])
    for (const words of ["Anyone staying?", "I am staying."])
      expect(together.transcripts[p - 1]).toContain(words);
  expect(together.stdout).toMatch(
    /^Player 1 \(goal 1, odd actions\): stopped, 6 tool calls, 1 tool error, 19 tokens, \d+ s, \$0\.250000\n {2}goal: place beacon\.upper \(call 6\), talk \(not met\), odd actions 0\/3 \(not met\), 3 not ruled\n {2}saw Player 2 in \d+ calls?, \d+ perceptions?\n/u,
  );
  expect(together.stdout).toMatch(
    /\nPlayer 4 \(goal 1\): stopped, 2 tool calls, 0 tool errors, 19 tokens, \d+ s, \$0\.250000\n {2}goal: place beacon\.upper \(call 2\), talk \(not met\)\n/u,
  );
  for (const wait of [3, 4])
    expect(together.stdout).toContain(`\n  goal: talk (call 3), stay 1/1 turns (call ${wait})\n`);
  expect(together.stdout).toContain("\nOdd actions not ruled on: 3\nReport: ");
  expect(together.stdout).not.toContain("Violation:");
  expect(together.code).toBe(0);

  // The move shows the place. A separate game read shows the player's win.
  const apartGoals = [
    { goal: "Win by reaching the chart gallery.", reach: { won: true } },
    { goal: "Walk to the chart gallery.", reach: { place: "beacon.gallery" } },
    { goal: "Stall in the hall.", reach: { place: "beacon.store" } },
  ];
  const apart = await run("private", "broken", apartGoals, ["--players", "3"]);
  expect(apart.report).toMatchObject({ mode: "private", steps: 7 });
  const [odd, walked, limited] = apart.report.players;
  expect(odd).toMatchObject({ score: 1, maximumScore: 1, won: true, reached: false });
  expect(walked).toMatchObject({ score: 1, maximumScore: 1, won: true });
  expect(limited).toMatchObject({ score: 0, maximumScore: 1, won: false });
  const comparison = await promisify(execFile)(
    process.execPath,
    [
      "node_modules/.bin/clockgrove",
      "world",
      "playtest",
      "compare",
      join("playtests", together.report.setId),
      apart.report.setId,
    ],
    options,
  );
  expect(comparison.stdout).toContain("Case overall: before 6 runs, after 3 runs");
  expect(comparison.stdout).toContain("scores reached after: 0: 3, 1: 2");
  expect(comparison.stdout).toContain("0.67 (2/3)");
  expect(comparison.stdout).toContain("refused referee-off");
  expect(comparison.stdout).toContain(`after ${apart.report.setId}\t$0.750000`);
  expect(odd).toMatchObject({ odd: true, outcome: "stopped", reached: false, toolCalls: 7 });
  expect(odd.parts).toEqual([{ part: "won", met: true, call: 7 }, unruled]);
  expect(apart.report).toMatchObject({ oddActionsNotRuled: 3, referee: null });
  expect(apart.stdout).toContain("odd actions 0/3 (not met), 3 not ruled\n");
  expect(odd.oddActions).toEqual(
    ODD.map((text, i) => ({
      call: i + 3,
      text,
      status: "refused",
      code: "referee-off",
      reply:
        "Free-form words are switched off in this world. Named actions still work; try one of the actions look lists.",
      ruled: false,
    })),
  );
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
  // The opening look and the next look both name the unseen Lamp in the hall description;
  // the broken pack keeps its visitor policy at another path.
  for (const player of [1, 2, 3])
    expect(apart.report.violations).toContainEqual(
      expect.objectContaining({
        player,
        call: 1,
        tool: "play_start",
        field: "look.place.description",
      }),
    );
  expect(apart.report.violations).toContainEqual(
    expect.objectContaining({
      player: 3,
      call: 2,
      tool: "play_look",
      field: "look.place.description",
    }),
  );
  expect(apart.code).toBe(1);
});
