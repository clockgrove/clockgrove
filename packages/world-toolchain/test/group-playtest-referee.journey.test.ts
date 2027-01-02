// The referee's answers in ./referee-records were made by hand, no model ran: replay.mjs,
// preloaded into the world host through NODE_OPTIONS, serves them in place of the AI gateway.
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { installRuntime } from "./installed-runtime.js";

const sdk = createRequire(new URL("../../../apps/runtime/package.json", import.meta.url)).resolve(
  "@modelcontextprotocol/client",
);
const lighthouse = fileURLToPath(
  new URL("../../../examples/world-packs/shared-lighthouse", import.meta.url),
);
const [UNAVAILABLE, UNPRICED, RULED, OVER] = [
  "Juggle the lighthouse.",
  "Hum to the lamp.",
  "Sing to the tide.",
  "Count the gulls aloud.",
];

const FITS_NONE =
  "Nothing you can do here matches that. You could look at Cistern; take the way called north, a way out; or talk to Keeper.";

// One scripted player: it saves its environment, joins and tries four odd actions, running the
// PostToolUse hook of its --settings after each call as Claude Code does.
const player = `#!/usr/bin/env node
import {createRequire} from "node:module";
import {execSync} from "node:child_process";
import {writeFileSync} from "node:fs";
const {Client, StreamableHTTPClientTransport} = createRequire(import.meta.url)(${JSON.stringify(sdk)});
writeFileSync(new URL("player-env.json", import.meta.url), JSON.stringify(process.env));
const args = process.argv.slice(2);
const option = key => args[args.indexOf(key)+1];
const hooks = (JSON.parse(option("--settings")).hooks?.PostToolUse ?? []).flatMap(h => h.hooks);
const client = new Client({name:"player", version:"1.0.0"});
await client.connect(new StreamableHTTPClientTransport(new URL(JSON.parse(option("--mcp-config")).mcpServers.world.url)));
const usage = {input_tokens:10, output_tokens:4};
const result = () => console.log(JSON.stringify({type:"result", subtype:"success", is_error:false, total_cost_usd:0.25, usage}));
let sequence = 0;
async function call(name, input) {
  const id = String(++sequence);
  console.log(JSON.stringify({type:"assistant",message:{model:"scripted-player",usage,content:[{type:"tool_use",name:"mcp__world__"+name,id,input}]}}));
  const {content, isError} = await client.callTool({name,arguments:input});
  console.log(JSON.stringify({type:"user",message:{content:[{type:"tool_result",tool_use_id:id,content,is_error:isError===true}]}}));
  const event = {hook_event_name:"PostToolUse", tool_name:"mcp__world__"+name, tool_input:input, tool_response:content};
  for (const {command} of hooks)
    if (JSON.parse(execSync(command, {input: JSON.stringify(event), encoding: "utf8"}) || "{}").continue === false) {
      result();
      await client.close();
      process.exit(0);
    }
  return JSON.parse(content[0].text);
}
const {token} = await call("play_join", {});
for (const text of ${JSON.stringify([UNAVAILABLE, UNPRICED, RULED, OVER])}) await call("play_act", {token, words:text});
await client.close();
result();
`;

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

it("rules odd actions with a capped referee and counts only the ruled ones, keeping its key in the world", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "group-playtest-referee-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  await writeFile(join(cwd, "claude"), player, { mode: 0o755 });
  await writeFile(
    join(cwd, "goals.json"),
    JSON.stringify([{ goal: "Try odd actions in the hall.", odd: 3 }]),
  );
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const key = randomUUID();
  const log = join(cwd, "referee.log");
  const replay = pathToFileURL(join(import.meta.dirname, "referee-records", "replay.mjs")).href;
  const playtest = async (...extra: string[]) => {
    const args = ["world", "playtest", "--pack", lighthouse, "--app", "claude-code"];
    args.push("--goals", "goals.json", "--players", "1", "--shared", "--steps", "6", ...extra);
    const env = {
      ...options.env,
      PATH: `${cwd}:${postgres}:${process.env.PATH}`,
      XDG_STATE_HOME: cwd,
      VERCEL_AI_GATEWAY_API_KEY: key,
      NODE_OPTIONS: `--import ${replay}`,
      REFEREE_REPLAY_LOG: log,
    };
    const result = await promisify(execFile)(
      process.execPath,
      ["node_modules/.bin/clockgrove", ...args],
      { ...options, env },
    ).catch((error) => error);
    return {
      code: result.code ?? 0,
      stdout: result.stdout as string,
      stderr: result.stderr as string,
    };
  };

  // Without a stated cap no referee, and no world, starts.
  expect(await playtest()).toEqual({
    code: 2,
    stdout: "",
    stderr: "VERCEL_AI_GATEWAY_API_KEY requires --spend-cap <dollars>\n",
  });
  expect(await readdir(cwd)).not.toContain("playtests");

  const { code, stdout, stderr } = await playtest("--spend-cap", "0.0042");
  const report = JSON.parse(await readFile(join(cwd, stdout.split("Report: ")[1]!.trim()), "utf8"));
  expect([code, stderr]).toEqual([0, ""]);
  const [p] = report.players;
  expect(p).toMatchObject({ outcome: "stopped", toolCalls: 5, costMicrousd: 250000 });
  // Only the ruled actions count toward the goal; the other two were answered without a ruling.
  expect(p.parts).toEqual([
    { part: "odd", actions: 3, tried: 2, unruled: 2, met: false, call: null },
  ]);
  const refused = (call: number, text: string, code: string, reply: string) => {
    return { call, text, status: "refused", code, reply, ruled: false };
  };
  expect(p.oddActions).toEqual([
    // The gateway's 500 ends the referee call; it is not allowed to fall back to another route.
    refused(
      2,
      UNAVAILABLE,
      "unavailable",
      "That couldn't be worked out just now. Try again, or try one of the actions look lists.",
    ),
    {
      call: 3,
      text: UNPRICED,
      status: "refused",
      code: "no-effect",
      reply: FITS_NONE,
      ruled: true,
    },
    {
      call: 4,
      text: RULED,
      status: "refused",
      code: "no-effect",
      reply: FITS_NONE,
      ruled: true,
    },
    refused(
      5,
      OVER,
      "referee-budget",
      "This world has spent what it allows for free-form words for now. Named actions still work; try one of the actions look lists.",
    ),
  ]);
  // The failed call reserves the full lighthouse menu, including the Cistern look, resident shove and unnamed destinations.
  // The referee spent the $0.0005 the gateway reported for one ruled call. The failed call and the
  // ruled call the gateway gave token counts but no cost for are counted as unpriced: the failed
  // call's whole reservation and the other's $0.00006 tariff estimate hold only against
  // the world's cap. What they hold leaves less than the most a fourth could cost, so the world
  // refused it itself and the host was never asked. The players' $0.25 is not the referee's.
  expect(report).toMatchObject({ oddActionsNotRuled: 2 });
  const { worldSpentMicrousd } = report.referee;
  const reserved = worldSpentMicrousd - 60 - 500;
  // Its size follows the menu and the question, so only what it means is fixed: the most a call could
  // cost, far over what one does, and more than the cap has left.
  expect(reserved).toBeGreaterThan(1000);
  expect(4200 - worldSpentMicrousd).toBeLessThan(reserved);
  expect(report.referee).toEqual({
    capMicrousd: 4200,
    spentMicrousd: 500,
    pricedCalls: 1,
    unpricedCalls: 2,
    refusedCalls: 0,
    worldSpentMicrousd,
    code: null,
  });
  const held = (worldSpentMicrousd / 1_000_000).toFixed(6);
  expect(stdout).toContain(
    `\nOdd actions not ruled on: 2\nReferee: $0.000500 spent of $0.004200 cap, 2 unpriced calls, 0 refused calls (world $${held} held against the cap)\n`,
  );
  // The world host sent the key with each call it made; the over-budget action never reached it.
  const bearer = createHash("sha256").update(`Bearer ${key}`).digest("hex");
  const requests = (await readFile(log, "utf8"))
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l));
  expect(requests).toEqual(
    [UNAVAILABLE, UNPRICED, RULED].map((action) => ({ action, authorization: bearer })),
  );
  // Nothing outside the world holds the key.
  const files = [join(cwd, "player-env.json"), ...(await filesUnder(join(cwd, "playtests")))];
  expect(files).toHaveLength(3);
  for (const text of [stdout, ...(await Promise.all(files.map((f) => readFile(f, "utf8"))))])
    expect(text).not.toContain(key);
});

it("counts no odd action stopped before its referee was asked, and every player's unruled ones", async () => {
  // Untyped JavaScript sources, loaded as the packed CLI loads them.
  const source = (name: string) => import(new URL(`../src/${name}`, import.meta.url).href);
  const { goalProgress } = await source("goal-reach.mjs");
  const { oddActions, oddActionsNotRuled } = await source("group-playtest.mjs");
  const attempt = (outcome: object) => ({
    name: "play_act",
    input: { words: "Sing." },
    answer: { outcome },
    error: false,
  });
  const act = (refusal: object) => ({
    name: "play_act",
    input: { action: { kind: "attempt", text: "Sing." } },
    answer: { outcome: { status: "refused", ...refusal } },
    error: false,
  });
  const calls = [
    // Another player's command moved first, and the runtime refused before any referee.
    attempt({ status: "refused", code: "world_command_conflict" }),
    attempt({ status: "refused", code: "http-409" }),
    // The private game was already won.
    act({ code: "won", reason: "Undo or start over to play again." }),
    // Refused on its merits.
    act({ code: "policy-denied", reason: "Nothing here takes deposits." }),
  ];
  expect(goalProgress({ odd: 2 }, calls)).toEqual([
    { part: "odd", actions: 2, tried: 1, unruled: 3, met: false, call: null },
  ]);
  expect(oddActions(calls).map(({ ruled }: { ruled: boolean }) => ruled)).toEqual([
    false,
    false,
    false,
    true,
  ]);
  // A player with no odd part still counts its unruled attempts.
  const talker = { parts: [{ part: "talk" }], oddActions: oddActions(calls.slice(0, 1)) };
  expect(oddActionsNotRuled([{ oddActions: oddActions(calls) }, talker])).toBe(4);
});
