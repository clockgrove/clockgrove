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

// Invocation 1 reports a tool error naming its home, then a missing API key; invocation 2 ends
// its session with an error result yet exits 0, then makes itself non-executable, so the third
// run cannot start it.
const player = `#!/usr/bin/env node
import {createRequire} from "node:module";
import {appendFileSync, chmodSync, readFileSync, writeFileSync} from "node:fs";
const {Client, StreamableHTTPClientTransport} = createRequire(import.meta.url)(${JSON.stringify(sdk)});
const counter = new URL("count", import.meta.url);
let n = 1;
try { n = Number(readFileSync(counter, "utf8")) + 1; } catch {}
writeFileSync(counter, String(n));
appendFileSync(new URL("planted", import.meta.url), process.env.HOME + "\\n");
if (n === 2) {
  console.log(JSON.stringify({type:"result",subtype:"error_during_execution",is_error:true,errors:["Connection failed"]}));
  chmodSync(new URL(import.meta.url), 0o644);
  process.exit(0);
}
const args = process.argv.slice(2);
const {world} = JSON.parse(args[args.indexOf("--mcp-config")+1]).mcpServers;
const client = new Client({name:"player", version:"1.0.0"});
await client.connect(new StreamableHTTPClientTransport(new URL(world.url)));
console.log(JSON.stringify({type:"assistant",message:{model:"scripted-player",content:[{type:"tool_use",name:"mcp__world__start_game",id:"1",input:{}},{type:"tool_use",name:"mcp__world__look",id:"2",input:{}}]}}));
const {content} = await client.callTool({name:"start_game",arguments:{}});
await client.close();
const error = "Error: cannot read " + process.env.HOME + "/.claude/settings.json";
console.log(JSON.stringify({type:"user",message:{content:[{type:"tool_result",tool_use_id:"1",content},{type:"tool_result",tool_use_id:"2",content:[{type:"text",text:error}]}]}}));
process.stderr.write("API key not found. Please log in.\\n");
process.exit(1);
`;

it("states a login refusal, an error result and an unstartable agent apart, without home paths", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "playtest-agent-errors-"));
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
  const env = {
    ...options.env,
    // No other claude on PATH: the non-executable stand-in must fail to start, not fall through.
    PATH: `${cwd}:${postgres}:${dirname(process.execPath)}:/usr/bin:/bin`,
    XDG_STATE_HOME: cwd,
    ANTHROPIC_API_KEY: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
    VERCEL_AI_GATEWAY_API_KEY: "",
  };
  const failure = await promisify(execFile)(
    process.execPath,
    [
      ...["node_modules/.bin/clockgrove", "world", "playtest", "--pack", "cave"],
      ...["--app", "claude-code", "--runs", "3"],
    ],
    { ...options, env },
  ).then(
    () => expect.fail("no run won, so the command must fail"),
    (error) => error,
  );
  expect(failure.code).toBe(1);
  const lines = failure.stdout.split("\n");
  expect(lines).toEqual([
    "Run 1: agent failed (refused for login or usage): API key not found. Please log in., score 0/1, 0 action calls",
    "Run 2: agent failed (exited with code 0): Connection failed, score ?/?, 0 action calls",
    "Run 3: agent failed (could not start: EACCES), score ?/?, 0 action calls",
    "",
  ]);
  const homes = (await readFile(join(cwd, "planted"), "utf8")).split("\n").filter(Boolean);
  expect(homes).toHaveLength(2);
  const folder = join(cwd, "playtests");
  const records = await Promise.all(
    (await readdir(folder)).map(async (file) => {
      const text = await readFile(join(folder, file), "utf8");
      for (const home of homes) expect(text).not.toContain(home);
      return JSON.parse(text);
    }),
  );
  const failures = records.map(({ failure }) => failure);
  expect(failures).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ reason: "refused", exitCode: 1, spawnError: null }),
      expect.objectContaining({ reason: "exited", exitCode: 0, detail: "Connection failed" }),
      { reason: "exited", exitCode: null, signal: null, spawnError: "EACCES", detail: "" },
    ]),
  );
  const refused = records.find(({ failure }) => failure.reason === "refused");
  expect(refused.calls[1].answer).toBe("Error: cannot read ~/.claude/settings.json");
});
