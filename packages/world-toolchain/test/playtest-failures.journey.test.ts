import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

type Agent = {
  won: boolean;
  exitCode: number | null;
  exitSignal: string | null;
  spawnError: string | null;
  diagnostics: { reported: string; stderr: string; resultError: boolean };
  detail: string;
  score: number | null;
  maximumScore: number | null;
  actions: number;
  calls: { name: string; answer: unknown }[];
};
type Verdict = {
  outcome: string;
  failure: { reason: string; exitCode: number | null; detail: string } | null;
};
// The toolchain's sources are untyped JavaScript, so the test names what it uses.
const {
  playClaude,
}: {
  playClaude: (options: {
    url: string;
    signal: AbortSignal;
    secrets: string[];
    tools?: string[];
  }) => Promise<Agent>;
} = await import(new URL("../src/claude.mjs", import.meta.url).href);
const {
  classify,
  describe,
}: {
  classify: (agent: Agent, ending: { interrupted: boolean; timedOut: boolean }) => Verdict;
  describe: (verdict: Verdict) => string;
} = await import(new URL("../src/playtest.mjs", import.meta.url).href);

const apiKey = "planted-api-key-0f3c9a";
const oauth = "planted-oauth-token-7d21be";
const token = "planted-guest-token-91e4d7";
const unissued = "cgg_" + "a_9-".repeat(8);

// Each stand-in `claude` fails its own way. It has the planted secrets in `planted` and leaves its
// home folder and process id in the file `started`.
const player = (cliHome: string, body: string) => `#!/usr/bin/env node
const {writeFileSync} = require("node:fs");
const {join} = require("node:path");
const planted = [process.env.ANTHROPIC_API_KEY, process.env.CLAUDE_CODE_OAUTH_TOKEN, process.env.HOME, ${JSON.stringify(cliHome)}].join(" ");
const started = () => writeFileSync(join(__dirname, "started"), process.env.HOME + "\\n" + process.pid + "\\n");
${body}
`;
const notInstalled = `
started();
process.stderr.write("Error: claude native binary not installed " + planted + " filler".repeat(60) + "\\n");
process.exitCode = 126;
`;
const refused = `
started();
const answer = {world:{worldId:"w"}, token:${JSON.stringify(token)}};
console.log(JSON.stringify({type:"assistant",message:{model:"scripted-player",content:[{type:"tool_use",name:"mcp__world__play_start",id:"1",input:{}}]}}));
console.log(JSON.stringify({type:"user",message:{content:[{type:"tool_result",tool_use_id:"1",content:[{type:"text",text:JSON.stringify(answer)}]}]}}));
const secrets = planted + " " + answer.token;
console.log(JSON.stringify({type:"result",subtype:"success",is_error:true,result:"Claude AI usage limit reached " + secrets}));
process.stderr.write(secrets + "\\n");
process.exitCode = 1;
`;
// Outlives the abort by far, yet ends by itself if the abort does not kill it.
const hangs = `
process.stderr.write("still thinking " + planted + "\\n");
started();
setTimeout(() => {}, 20_000);
`;
// Reports a tool error naming its home folder, then a missing API key.
const missingKey = `
started();
console.log(JSON.stringify({type:"assistant",message:{model:"scripted-player",content:[{type:"tool_use",name:"mcp__world__play_start",id:"1",input:{}},{type:"tool_use",name:"mcp__world__play_look",id:"2",input:{}}]}}));
const answer = {world:{worldId:"w"}, token:${JSON.stringify(token)}};
const error = "Error: cannot read " + process.env.HOME + "/.claude/settings.json";
console.log(JSON.stringify({type:"user",message:{content:[{type:"tool_result",tool_use_id:"1",content:[{type:"text",text:JSON.stringify(answer)}]},{type:"tool_result",tool_use_id:"2",content:[{type:"text",text:error}]}]}}));
process.stderr.write("API key not found. Please log in.\\n");
process.exitCode = 1;
`;
// Ends its session with an error result, yet exits 0.
const errorResult = `
started();
console.log(JSON.stringify({type:"result",subtype:"error_during_execution",is_error:true,errors:["Connection failed"]}));
`;
// Joins a shared world, then every later line repeats the token it was given.
const sharedJoin = `
started();
const token = ${JSON.stringify(token)};
const echo = ${JSON.stringify(unissued)};
console.log(JSON.stringify({type:"assistant",message:{model:"scripted-player",content:[{type:"tool_use",name:"mcp__world__play_join",id:"1",input:{}},{type:"tool_use",name:"mcp__world__play_look",id:"2",input:{token}}]}}));
console.log(JSON.stringify({type:"user",message:{content:[{type:"tool_result",tool_use_id:"1",content:[{type:"text",text:JSON.stringify({personaId:"persona-guest-1", token})}]},{type:"tool_result",tool_use_id:"2",content:[{type:"text",text:"No visitor holds " + token + " or " + echo}]}]}}));
console.log(JSON.stringify({type:"result",subtype:"success",is_error:true,result:"Stopped holding " + token}));
process.stderr.write(token + " " + echo + "\\n");
process.exitCode = 1;
`;

/** Puts a stand-in `claude` first on PATH, with the planted secrets in the environment. */
async function standIn() {
  const cwd = await mkdtemp(join(tmpdir(), "playtest-failures-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const cliHome = join(cwd, "cli-home-5be8");
  vi.stubEnv("PATH", `${cwd}:${process.env.PATH}`);
  vi.stubEnv("HOME", cliHome);
  vi.stubEnv("ANTHROPIC_API_KEY", apiKey);
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", oauth);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const started = join(cwd, "started");
  const run = async (
    body: string,
    { stopOnceStarted = false, tools }: { stopOnceStarted?: boolean; tools?: string[] } = {},
  ) => {
    await rm(started, { force: true });
    await writeFile(join(cwd, "claude"), player(cliHome, body), { mode: 0o755 });
    const limit = new AbortController();
    const playing = playClaude({
      url: "http://127.0.0.1:1/mcp",
      signal: limit.signal,
      secrets: [],
      ...(tools && { tools }),
    });
    if (stopOnceStarted) {
      await vi.waitFor(async () => expect(await readFile(started, "utf8")).toMatch(/\n\d+\n$/u), {
        timeout: 15_000,
      });
      limit.abort();
    }
    const agent = await playing;
    const verdict = classify(agent, { interrupted: false, timedOut: limit.signal.aborted });
    const line = describe(verdict);
    const [agentHome, pid] = (await readFile(started, "utf8")).split("\n");
    expect(agentHome).toMatch(/clockgrove-claude-/u);
    for (const text of [JSON.stringify(agent), JSON.stringify(verdict), line]) {
      for (const secret of [apiKey, oauth, token, unissued, agentHome, cliHome])
        expect(text).not.toContain(secret);
    }
    return { agent, verdict, line, pid: Number(pid) };
  };
  return { cwd, run };
}

it("states each failed, refused or timed-out run with a short redacted reason", async () => {
  const { run } = await standIn();
  const missing = await run(notInstalled);
  expect(missing.line).toMatch(/^agent failed \(not installed\): .*native binary not installed/u);
  expect(missing.agent).toMatchObject({ score: null, maximumScore: null, actions: 0 });
  expect(missing.verdict).toMatchObject({
    outcome: "failed",
    failure: { reason: "not-installed", exitCode: 126 },
  });
  const { detail } = missing.verdict.failure!;
  expect(detail).toContain("native binary not installed");
  expect(detail.length).toBeLessThanOrEqual(301);
  expect(detail).toMatch(/…$/u);
  expect(missing.line).toContain(detail);

  const limited = await run(refused);
  expect(limited.line).toMatch(/^agent failed \(refused for login or usage\): .*usage limit/u);
  expect(limited.agent).toMatchObject({ score: null, maximumScore: null, actions: 0 });
  expect(limited.verdict).toMatchObject({
    outcome: "failed",
    failure: { reason: "refused", exitCode: 1 },
  });

  // Stopping a hung player kills its process, so it cannot go on spending.
  const hung = await run(hangs, { stopOnceStarted: true });
  expect(hung.agent).toMatchObject({ exitCode: null, exitSignal: "SIGKILL" });
  expect(hung.agent.diagnostics.stderr).toContain("still thinking");
  expect(() => process.kill(hung.pid, 0)).toThrow("ESRCH");
  expect(hung.verdict).toEqual({ outcome: "timed-out", failure: null });
  expect(hung.line).toBe("ran out of time");
});

it("states a login refusal, an error result and an unstartable agent apart, without home paths", async () => {
  const { cwd, run } = await standIn();
  const refusal = await run(missingKey);
  expect(refusal.line).toBe(
    "agent failed (refused for login or usage): API key not found. Please log in.",
  );
  expect(refusal.agent).toMatchObject({ score: null, maximumScore: null, actions: 0 });
  expect(refusal.verdict.failure).toMatchObject({
    reason: "refused",
    exitCode: 1,
    spawnError: null,
  });
  expect(refusal.agent.calls[1]!.answer).toBe("Error: cannot read ~/.claude/settings.json");

  const stopped = await run(errorResult);
  expect(stopped.line).toBe("agent failed (exited with code 0): Connection failed");
  expect(stopped.agent).toMatchObject({ score: null, maximumScore: null, actions: 0 });
  expect(stopped.verdict.failure).toMatchObject({
    reason: "exited",
    exitCode: 0,
    detail: "Connection failed",
  });

  // No other claude on PATH: the non-executable stand-in must fail to start, not fall through.
  await chmod(join(cwd, "claude"), 0o644);
  vi.stubEnv("PATH", cwd);
  const unstartable = await playClaude({
    url: "http://127.0.0.1:1/mcp",
    signal: new AbortController().signal,
    secrets: [],
  });
  expect(unstartable).toMatchObject({ score: null, maximumScore: null, actions: 0 });
  const verdict = classify(unstartable, { interrupted: false, timedOut: false });
  expect(describe(verdict)).toBe("agent failed (could not start: EACCES)");
  expect(verdict.failure).toEqual({
    reason: "exited",
    exitCode: null,
    signal: null,
    spawnError: "EACCES",
    detail: "",
  });
});

it("keeps a shared player's token out of its calls, transcript events and failure", async () => {
  const { run } = await standIn();
  // `run` checks that the whole result, its events included, never holds the token.
  const { agent, line } = await run(sharedJoin, { tools: ["play_join", "play_look"] });
  expect(agent.calls).toMatchObject([
    { name: "play_join", answer: { personaId: "persona-guest-1", token: "[redacted]" } },
    { name: "play_look", answer: "No visitor holds [redacted] or [redacted]" },
  ]);
  expect(line).toBe(
    "agent failed (exited with code 1): Stopped holding [redacted] [redacted] [redacted]",
  );
});
