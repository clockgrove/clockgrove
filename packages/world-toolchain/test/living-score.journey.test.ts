// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 16
// test-claim: The installed recorder keeps a high score and both refusals, but a new game cancels the win.
import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, onTestFinished } from "vitest";
import { lighthouseGameSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy, writePack } from "../../simulator/test/fixtures/winnability.js";
import { installRuntime } from "./installed-runtime.js";

const sdk = createRequire(new URL("../../../apps/runtime/package.json", import.meta.url)).resolve(
  "@modelcontextprotocol/client",
);
const guess = { kind: "carry", act: "pickup", thingId: "never-seen" };
const free = { words: "Make the desk sparkle.", toolId: "beacon.hammer", targetId: "beacon.desk" };
const actions = [guess, { kind: "go", exit: "nowhere" }, { kind: "go", exit: "north" }];

// Only the player is scripted. In particular it skips play_games between acts.
const player = `#!/usr/bin/env node
import {createRequire} from "node:module";
const {Client, StreamableHTTPClientTransport} = createRequire(import.meta.url)(${JSON.stringify(sdk)});
const {world} = JSON.parse(process.argv[process.argv.indexOf("--mcp-config")+1]).mcpServers;
const client = new Client({name:"player", version:"1.0.0"});
await client.connect(new StreamableHTTPClientTransport(new URL(world.url)));
let sequence = 0;
async function call(name,input) {
  const id = String(++sequence);
  console.log(JSON.stringify({type:"assistant",message:{content:[{type:"tool_use",name:"mcp__world__"+name,id,input}]}}));
  const {content,isError} = await client.callTool({name,arguments:input});
  console.log(JSON.stringify({type:"user",message:{content:[{type:"tool_result",tool_use_id:id,content,is_error:isError}]}}));
  return JSON.parse(content[0].text);
}
const {token} = await call("play_start",{entry:"one"});
for (const action of ${JSON.stringify(actions)}) await call("play_act",{token,action});
await call("play_games",{token});
const second = await call("play_start",{entry:"one"});
await call("play_act",{token:second.token,...${JSON.stringify(free)}});
await call("play_games",{token:second.token});
await client.close();
`;

it("records scores and refusals through a restart and compares the best scores", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "score-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const options = await installRuntime(cwd);
  const tower = await lighthouseGameSource("gallery");
  await editVisitorPolicy(tower, (policy) => ({
    ...policy,
    games: policy.games?.map((game) => ({ ...game, score: { ...game.score!, maximum: 7 } })),
  }));
  await writePack(join(cwd, "tower"), tower);
  await writeFile(join(cwd, "claude"), player, { mode: 0o755 });
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const run = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      ["node_modules/.bin/clockgrove", "world", "playtest", ...args],
      {
        ...options,
        env: {
          ...options.env,
          PATH: `${cwd}:${postgres}:${process.env.PATH}`,
          XDG_STATE_HOME: cwd,
        },
      },
    );
  await expect(run("--pack", "tower", "--app", "claude-code")).rejects.toMatchObject({
    code: 1,
    stdout: expect.stringContaining("score 1/7, 4 action calls"),
  });
  const folder = join(cwd, "playtests");
  const record = JSON.parse(await readFile(join(folder, (await readdir(folder))[0]!), "utf8"));
  expect(record).toMatchObject({ won: false, score: 1, maximumScore: 7 });
  const calls = record.calls;
  expect(
    calls
      .slice(1, 4)
      .map((c: { answer: { gameScore: { score: number } } }) => c.answer.gameScore.score),
  ).toEqual([0, 0, 1]);
  expect(calls[1].input.action).toEqual(guess);
  expect(calls.at(-2).input).toEqual({ ...free, token: "[redacted]" });
  const save = () => run("save", "--pack", "tower", "--record", "win.json");
  await writeFile(join(cwd, "win.json"), JSON.stringify({ ...record, won: true }));
  await expect(save()).rejects.toMatchObject({
    stderr: expect.stringContaining("did not end in a win"),
  });
  await writeFile(
    join(cwd, "win.json"),
    JSON.stringify({ ...record, won: true, calls: calls.slice(0, 4) }),
  );
  await save();
  const { steps } = JSON.parse(
    await readFile(join(cwd, "tower/playtest-goldens/win.json"), "utf8"),
  );
  expect(steps[0]).toMatchObject({
    action: guess,
    status: "refused",
    outcome: calls[1].answer.outcome.code,
  });
  expect(steps[1]).toMatchObject({ status: "refused", outcome: "no-exit" });
  expect(steps.map((s: { state: { score: number } }) => s.state.score)).toEqual([0, 0, 1]);
  expect(steps.at(-1)).toMatchObject({ won: true, outcome: "won" });
  for (const side of ["before", "after"]) {
    await mkdir(join(cwd, side));
    await writeFile(
      join(cwd, side, "zero.json"),
      JSON.stringify({ ...record, runId: "zero", calls: calls.slice(-3), score: 0 }),
    );
  }
  await writeFile(join(cwd, "before", "peak.json"), JSON.stringify({ ...record, score: 0 }));
  const { stdout } = await run("compare", "before", "after");
  expect(stdout).toContain("scores reached before: 0: 2, 1: 1, 2-7: 0");
  expect(stdout).toContain("scores reached after: 0: 1, 1-7: 0");
  expect((await run("replay", "--pack", "tower")).stdout).toContain("win: passed, 3 steps");
});
