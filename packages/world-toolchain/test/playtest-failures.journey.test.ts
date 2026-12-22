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
const apiKey = "planted-api-key-0f3c9a";
const oauth = "planted-oauth-token-7d21be";
// The limit bounds only the agent session (invocation 2 needs about 0.1 s); the third run waits it out.
const timeLimit = "3";

// Each invocation of the stand-in fails differently: not installed, refused, then hangs.
const player = (cliHome: string) => `#!/usr/bin/env node
import {createRequire} from "node:module";
import {appendFileSync, readFileSync, writeFileSync} from "node:fs";
const {Client, StreamableHTTPClientTransport} = createRequire(import.meta.url)(${JSON.stringify(sdk)});
const counter = new URL("count", import.meta.url);
let n = 1;
try { n = Number(readFileSync(counter, "utf8")) + 1; } catch {}
writeFileSync(counter, String(n));
const planted = [process.env.ANTHROPIC_API_KEY, process.env.CLAUDE_CODE_OAUTH_TOKEN, process.env.HOME, ${JSON.stringify(cliHome)}];
appendFileSync(new URL("planted", import.meta.url), process.env.HOME + "\\n");
const filler = " filler".repeat(60);
if (n === 1) {
  process.stderr.write("Error: claude native binary not installed " + planted.join(" ") + filler + "\\n");
  process.exit(126);
}
if (n === 3) {
  process.stderr.write("still thinking " + planted.join(" ") + "\\n");
  setInterval(() => {}, 1000);
} else {
  const args = process.argv.slice(2);
  const {world} = JSON.parse(args[args.indexOf("--mcp-config")+1]).mcpServers;
  const client = new Client({name:"player", version:"1.0.0"});
  await client.connect(new StreamableHTTPClientTransport(new URL(world.url)));
  console.log(JSON.stringify({type:"assistant",message:{model:"scripted-player",content:[{type:"tool_use",name:"mcp__world__start_game",id:"1",input:{}}]}}));
  const {content} = await client.callTool({name:"start_game",arguments:{}});
  console.log(JSON.stringify({type:"user",message:{content:[{type:"tool_result",tool_use_id:"1",content}]}}));
  await client.close();
  const {token} = JSON.parse(content[0].text);
  appendFileSync(new URL("planted", import.meta.url), token + "\\n");
  const secrets = [...planted, token].join(" ");
  console.log(JSON.stringify({type:"result",subtype:"success",is_error:true,result:"Claude AI usage limit reached " + secrets}));
  process.stderr.write(secrets + "\\n");
  process.exitCode = 1;
}
`;

it("states each failed, refused or timed-out run with a short redacted reason", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "playtest-failures-"));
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
  const cliHome = join(cwd, "cli-home-5be8");
  await mkdir(cliHome);
  await writeFile(join(cwd, "claude"), player(cliHome), { mode: 0o755 });
  const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
  const env = {
    ...options.env,
    PATH: `${cwd}:${postgres}:${process.env.PATH}`,
    XDG_STATE_HOME: cwd,
    HOME: cliHome,
    ANTHROPIC_API_KEY: apiKey,
    CLAUDE_CODE_OAUTH_TOKEN: oauth,
    VERCEL_AI_GATEWAY_API_KEY: "",
  };
  const cli = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      ["node_modules/.bin/clockgrove", "world", "playtest", ...args],
      { ...options, env },
    );
  const failure = await cli(
    ...["--pack", "cave", "--app", "claude-code", "--runs", "3", "--time-limit", timeLimit],
  ).then(
    () => expect.fail("no run won, so the command must fail"),
    (error) => error,
  );
  expect(failure.code).toBe(1);
  const lines = failure.stdout.split("\n");
  expect(lines).toHaveLength(4);
  expect(lines[0]).toMatch(
    /^Run 1: agent failed \(not installed\): .*native binary not installed/u,
  );
  expect(lines[0]).toMatch(/, score \?\/\?, 0 action calls$/u);
  expect(lines[1]).toMatch(/^Run 2: agent failed \(refused for login or usage\): .*usage limit/u);
  expect(lines[1]).toMatch(/, score 0\/1, 0 action calls$/u);
  expect(lines[2]).toBe("Run 3: ran out of time, score ?/?, 0 action calls");
  const [agentHome1, agentHome2, token, agentHome3] = (
    await readFile(join(cwd, "planted"), "utf8")
  ).split("\n");
  const planted = [apiKey, oauth, token, agentHome1, agentHome2, agentHome3, cliHome];
  expect(token).toMatch(/\S{16}/u);
  const folder = join(cwd, "playtests");
  const texts = await Promise.all(
    (await readdir(folder)).map((file) => readFile(join(folder, file), "utf8")),
  );
  for (const text of [failure.stdout, failure.stderr, ...texts]) {
    for (const secret of planted) expect(text).not.toContain(secret);
  }
  const records = texts.map((text) => JSON.parse(text));
  expect(
    records.map(({ outcome, failure }) => [outcome, failure?.reason ?? null, failure?.exitCode]),
  ).toEqual(
    expect.arrayContaining([
      ["failed", "not-installed", 126],
      ["failed", "refused", 1],
      ["timed-out", null, undefined],
    ]),
  );
  expect(records).toHaveLength(3);
  const installedFailure = records.find(({ failure }) => failure?.reason === "not-installed");
  expect(installedFailure.failure.detail).toContain("native binary not installed");
  expect(installedFailure.failure.detail.length).toBeLessThanOrEqual(301);
  expect(installedFailure.failure.detail).toMatch(/…$/u);
  expect(records.find(({ outcome }) => outcome === "timed-out").failure).toBeNull();
  expect(lines[0]).toContain(installedFailure.failure.detail);
  const { stdout: costs } = await cli("cost");
  for (const { runId } of records) expect(costs).toContain(`run ${runId}\t`);
});
