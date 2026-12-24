import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { lighthouseSource } from "../../simulator/test/fixtures/winnability.js";
import { installRuntime } from "./installed-runtime.js";

const sdk = createRequire(new URL("../../../apps/runtime/package.json", import.meta.url)).resolve(
  "@modelcontextprotocol/client",
);
const lighthouse = fileURLToPath(
  new URL("../../../examples/world-packs/shared-lighthouse", import.meta.url),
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
if (run.tools[0] === "mcp__world__shared_join") {
  const {token} = await call("shared_join", {});
  writeFileSync(new URL("token-" + process.pid, dir), token);
  // A guest perceives only what happens after it joined: everyone joins before anyone speaks.
  await meet("joined", run.players);
  if (odd) {
    for (const text of ${JSON.stringify(ODD)}) await call("shared_attempt", {token, text});
    await call("shared_look", {token:"forged"});
  }
  if (prompt.includes("Find the pilot")) {
    // These arrive in the gallery first; their goal ends their sessions there.
    after = () => mark("found");
    await call("shared_go", {token, exit:"north"});
    stopped();
  } else if (prompt.includes("Meet the others")) {
    // These arrive and say nothing, so their goal to talk is never met and they end unreached.
    await until("found", 2);
    await call("shared_go", {token, exit:"north"});
  } else {
    // One hall player speaks, the other emotes and answers; each then waits its one turn.
    let first = true;
    try { writeFileSync(new URL("hall-first", dir), "", {flag:"wx"}); } catch { first = false; }
    if (first) {
      await call("shared_say", {token, text:"Anyone staying?"});
      mark("first-said");
      await until("second-said", 1);
    } else {
      await until("first-said", 1);
      await call("shared_emote", {token, text:"waves."});
      await call("shared_say", {token, text:"I am staying."});
      mark("second-said");
    }
    await call("shared_wait", {token});
    stopped();
  }
} else {
  const {gameId, token} = await call("start_game", {});
  writeFileSync(new URL("token-" + process.pid, dir), token);
  await call("look", {gameId, token});
  if (odd) for (const text of ${JSON.stringify(ODD)}) await call("act", {gameId, token, action:{kind:"attempt", text}});
  if (prompt.includes("gallery")) {
    await call("act", {gameId, token, action:{kind:"move", exit:"north"}});
    if (!odd) stopped();
  } else {
    await call("look", {gameId, token:"forged"});
    limited = true;
  }
}
await client.close();
result(limited);
if (limited) process.exitCode = 1;
`;

async function writeBrokenPack(dir: string) {
  const game = {
    points: [{ id: "charts", when: { kind: "moved", spaceId: "beacon.gallery" } }],
    win: { points: ["charts"] },
  };
  const { manifest, resources } = await lighthouseSource((policy) => ({
    ...policy,
    game,
    sharedGuests: true,
    opening: "The Lamp burns overhead.",
    // The lamp stands in the lantern room, out of sight of the hall that names it here.
    spaces: policy.spaces.map((space) =>
      space.id === "beacon.hall"
        ? { ...space, description: `${space.description} The Lamp burns overhead.` }
        : space,
    ),
  }));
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
    const steps = tag === "shared" ? 7 : 6;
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
      expect(text).not.toMatch(/eyJ[\w-]+\.[\w-]+\.[\w-]+/u);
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
      code: "unavailable",
      reply:
        "That couldn't be worked out just now. Try again, or try one of the actions look lists.",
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

  // Privately a place is shown by its position in the pack, and a move's answer by its look.
  const apartGoals = [
    { goal: "Win by reaching the chart gallery.", reach: { won: true } },
    { goal: "Walk to the chart gallery.", reach: { place: "beacon.gallery" } },
    { goal: "Stall in the hall.", reach: { place: "beacon.store" } },
  ];
  const apart = await run("private", "broken", apartGoals, ["--players", "3"]);
  expect(apart.report).toMatchObject({ mode: "private", steps: 6 });
  const [odd, walked, limited] = apart.report.players;
  expect(odd).toMatchObject({ odd: true, outcome: "stopped", reached: false, toolCalls: 6 });
  expect(odd.parts).toEqual([{ part: "won", met: true, call: 6 }, unruled]);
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
  // A guest no look listed is still caught by its public name, as by its id (#1869).
  const unseen = "persona-guest-4bdb351cd0b3e1e7";
  const shared = (personaId: string, calls: unknown[]) => ({
    player: personaId === unseen ? 3 : 2,
    runId: `run-${personaId}`,
    personaId,
    calls,
  });
  const told = [
    { name: "shared_wait", answer: { perceived: ["You hear Guest 4bdb35 nearby."] } },
    { name: "shared_wait", answer: { perceived: [`You hear ${unseen} nearby.`] } },
  ];
  const named = checkPerception({
    vocabulary,
    players: [shared("persona-guest-0a0a0a0a0a0a0a0a", told), shared(unseen, [])],
  });
  expect(named).toEqual([
    expect.objectContaining({ call: 1, id: unseen, name: "Guest 4bdb35" }),
    expect.objectContaining({ call: 2, id: unseen }),
  ]);
});

it("credits a pending action at the retry that settles it and never an unanswered call", async () => {
  const { goalProgress } = (await import(
    new URL("../src/goal-reach.mjs", import.meta.url).href
  )) as { goalProgress: (parts: unknown, calls: unknown[]) => unknown[] };
  const { oddActions } = (await import(
    new URL("../src/group-playtest.mjs", import.meta.url).href
  )) as { oddActions: (calls: unknown[]) => unknown[] };
  const pending = (retry: string) => ({
    outcome: { status: "pending", code: "owner_mailbox_timeout", retry },
  });
  const retry = (token: string, answer: unknown) => ({
    name: "shared_retry",
    input: { token: "guest-token", retry: token },
    answer,
    error: false,
  });
  const shared = [
    { name: "shared_join", input: {}, answer: { personaId: "p-1" }, error: false },
    { name: "shared_say", input: { text: "Hello." }, answer: pending("r-say"), error: false },
    { name: "shared_attempt", input: { text: "Juggle." }, answer: pending("r-odd"), error: false },
    retry("r-say", { outcome: { status: "committed", text: "You said: Hello." } }),
    retry("r-odd", pending("r-odd-2")),
    retry("r-odd-2", { outcome: { status: "refused", code: "no", reason: "You cannot juggle." } }),
    {
      name: "shared_wait",
      input: {},
      answer: {
        outcome: { status: "waited" },
        speech: [{ kind: "say", text: "Hi there.", speaker: { id: "p-2", name: "Ann" } }],
      },
      error: false,
    },
  ];
  // The world refused the juggling on its merits: a ruling.
  expect(goalProgress({ talk: true, odd: 1 }, shared)).toEqual([
    { part: "talk", met: true, call: 7 },
    { part: "odd", actions: 1, tried: 1, unruled: 0, met: true, call: 6 },
  ]);
  const juggled = { call: 3, text: "Juggle.", status: "refused", code: "no" };
  expect(oddActions(shared)).toEqual([{ ...juggled, reply: "You cannot juggle.", ruled: true }]);
  expect(goalProgress({ odd: 1 }, shared.slice(0, 5))).toEqual([
    { part: "odd", actions: 1, tried: 0, unruled: 1, met: false, call: null },
  ]);
  // The session ended before these results came: no wait, speech or attempt is credited.
  const cut = [
    { name: "act", input: { action: { kind: "wait" } }, answer: null, error: false },
    {
      name: "act",
      input: { action: { kind: "attempt", text: "Fly." } },
      answer: null,
      error: false,
    },
    { name: "shared_wait", input: {}, answer: null, error: false },
  ];
  expect(goalProgress({ stay: 1, odd: 1 }, cut)).toEqual([
    { part: "stay", turns: 1, stayed: 0, met: false, call: null },
    { part: "odd", actions: 1, tried: 0, unruled: 0, met: false, call: null },
  ]);
  expect(oddActions(cut)).toEqual([]);
});
