import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const prefix = "mcp__world__";
// Keep transcript indices identical at capture and save, independently of tool grants.
/** @param {string[]} names */
const recordedTools = (names) =>
  [...names, "play_hint", "play_leave", "play_undo", "play_start"].map((name) => prefix + name);

// 300 characters fit a few terminal lines and hold a CLI's first error message; 8 KiB of
// stderr bounds memory while still covering that message.
const detailLength = 300;
const stderrBytes = 8192;
export const livingTools = ["play_start", "play_look", "play_act", "play_games"];
export const livingPrompt =
  'Play this world unaided. Call play_start once with entry "one". Pass its token to play_look, play_act and play_games. Use only ids from your look. Check play_games after each action for your score and ending.';
const defaultPrompt = livingPrompt + " Solve the game and maximize your score. Stop when you win.";

/**
 * @param {{url:string, signal:AbortSignal, secrets:string[], tools?:string[], prompt?:string,
 *   maxTurns?:number, stopHook?:string, nextCall?:()=>number}} options tools are MCP tool names without the server
 *   prefix; stopHook is the source of a Node script Claude Code runs after each world call, whose
 *   `{"continue": false}` ends the session (its result event still carries tokens and cost)
 */
export async function playClaude({
  url,
  signal,
  secrets,
  tools: names = livingTools,
  prompt = defaultPrompt,
  maxTurns,
  stopHook,
  nextCall,
}) {
  const tools = names.map((name) => `${prefix}${name}`);
  const recorded = recordedTools(names);
  const home = await mkdtemp(join(tmpdir(), "clockgrove-claude-"));
  const { PATH, CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY } = process.env;
  try {
    /** @type {Record<string, unknown>} */
    const settings = { disableAllHooks: true, disableClaudeAiConnectors: true };
    if (stopHook !== undefined) {
      const script = join(home, "stop-hook.mjs");
      await writeFile(script, stopHook, { mode: 0o600 });
      const command = `${quote(process.execPath)} ${quote(script)}`;
      Object.assign(settings, {
        disableAllHooks: false,
        hooks: { PostToolUse: [{ matcher: `${prefix}.*`, hooks: [{ type: "command", command }] }] },
      });
    }
    const child = spawn(
      "claude",
      [
        "--print",
        "--verbose",
        "--output-format",
        "stream-json",
        "--no-session-persistence",
        "--setting-sources",
        "",
        "--disable-slash-commands",
        "--settings",
        JSON.stringify(settings),
        "--strict-mcp-config",
        "--mcp-config",
        JSON.stringify({ mcpServers: { world: { type: "http", url } } }),
        "--tools",
        "",
        "--permission-mode",
        "dontAsk",
        ...(maxTurns === undefined ? [] : ["--max-turns", String(maxTurns)]),
        "--allowedTools",
        ...tools,
        "--",
        prompt,
      ],
      {
        cwd: home,
        stdio: ["ignore", "pipe", "pipe"],
        signal,
        killSignal: "SIGKILL",
        env: {
          PATH,
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
          CLAUDE_CODE_OAUTH_TOKEN,
          ANTHROPIC_API_KEY,
        },
      },
    );
    /** @type {Buffer[]} */
    const stderr = [];
    let stderrSize = 0;
    child.stderr.on("data", (/** @type {Buffer} */ chunk) => {
      if (stderrSize >= stderrBytes) return;
      const kept = chunk.subarray(0, stderrBytes - stderrSize);
      stderr.push(kept);
      stderrSize += kept.length;
    });
    /** @type {Promise<{exitCode:number|null, exitSignal:string|null, spawnError:string|null}>} */
    const finished = new Promise((resolve) => {
      child.once("error", (error) => {
        // Aborting kills the child; its close event still reports how it ended.
        if (error.name === "AbortError") return;
        resolve({
          exitCode: null,
          exitSignal: null,
          spawnError: /** @type {NodeJS.ErrnoException} */ (error).code ?? "ERROR",
        });
      });
      child.once("close", (code, closeSignal) =>
        resolve({ exitCode: code, exitSignal: closeSignal, spawnError: null }),
      );
    });
    /** @type {string[]} */
    const reported = [];
    const calls = new Map();
    let model = null;
    let agent = null;
    let resultError = false;
    /** @type {string|null} */
    let resultSubtype = null;
    /** @type {unknown[]} */
    const events = [];
    for await (const line of createInterface({ input: child.stdout })) {
      const event = parse(line);
      if (event !== null) events.push(event);
      if (event?.type === "result") {
        agent = agentTotal(event);
        resultError = event.is_error === true;
        resultSubtype = typeof event.subtype === "string" ? event.subtype : null;
        if (event.is_error === true || event.subtype !== "success")
          reported.push(...errorTexts(event));
      }
      if (event?.type === "assistant" && typeof event.error === "string")
        reported.push(event.error);
      if (event?.type === "assistant" && typeof event.message?.model === "string")
        model = event.message.model;
      collect(calls, event, recorded, nextCall);
    }
    const ending = await finished;
    const credentials = new Set([...secrets, CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY]);
    let actions = 0;
    let toolErrors = 0;
    let last;
    const gameIds = new Set();
    const worlds = new Map();
    for (const call of calls.values()) {
      if (call.name === "play_start" && typeof call.answer?.world?.worldId === "string") {
        gameIds.add(call.answer.world.worldId);
        if (call.answer.token) worlds.set(call.answer.token, call.answer.world.worldId);
      }
      if (worlds.has(call.input?.token)) {
        call.worldId = worlds.get(call.input.token);
        if (call.answer?.token) worlds.set(call.answer.token, call.worldId);
      }
      if (call.name === "play_games" && !call.error) {
        const { playing = [], ended = [] } = call.answer ?? {};
        for (const game of [...playing, ...ended]) {
          const player = game.players.find((/** @type {any} */ one) => one.you);
          if (player && last?.outcome !== "won")
            last = {
              outcome: player.result === "win" ? "won" : "playing",
              score: player.score,
            };
        }
      }
      if (call.name === "play_start" && typeof call.answer?.invitation === "string")
        credentials.add(call.answer.invitation);
      if (typeof call.answer?.token === "string") credentials.add(call.answer.token);
      if (call.error) toolErrors++;
      if (call.name === "play_act") actions++;
    }
    const paths = [home, homedir()].filter(Boolean).sort((a, b) => b.length - a.length);
    /** @param {string} text */
    const scrub = (text) => {
      text = text
        .replace(/sk-ant-[\w-]+/g, "[redacted]")
        .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[redacted]");
      for (const path of paths) text = text.replaceAll(path, "~");
      return text;
    };
    /** @param {string} text */
    const clean = (text) => {
      for (const token of credentials) if (token) text = text.replaceAll(token, "[redacted]");
      return scrub(text).replace(/\s+/g, " ").trim();
    };
    const reportedText = clean(reported.join(" "));
    const stderrText = clean(Buffer.concat(stderr).toString("utf8"));
    const combined = [reportedText, stderrText].filter(Boolean).join(" ");
    return {
      agent,
      ...ending,
      diagnostics: { reported: reportedText, stderr: stderrText, resultError },
      detail: combined.length > detailLength ? `${combined.slice(0, detailLength)}…` : combined,
      ...redact(
        { model, gameIds: [...gameIds], calls: [...calls.values()], events },
        credentials,
        scrub,
      ),
      toolErrors,
      resultSubtype,
      harnessCompleted: ending.exitCode === 0,
      actions,
      won: last?.outcome === "won",
      score: last && Number.isFinite(last.score) ? last.score : null,
      maximumScore: /** @type {number | null} */ (null),
    };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/** @param {string} text a POSIX shell word */
function quote(text) {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/** @param {number} value */
function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** @param {{total_cost_usd:number, usage?:Record<string,number>}} result */
function agentTotal({ total_cost_usd: usd, usage }) {
  const price = Number.isFinite(usd) && usd >= 0 ? count(Math.round(usd * 1_000_000)) : null;
  const input = count(usage?.input_tokens ?? NaN);
  const cached = count(usage?.cache_read_input_tokens ?? 0);
  const written = count(usage?.cache_creation_input_tokens ?? 0);
  return {
    calls: 1,
    knownCostMicrousd: price ?? 0,
    unknownCalls: price === null ? 1 : 0,
    inputTokens:
      input === null || cached === null || written === null
        ? null
        : count(input + cached + written),
    outputTokens: count(usage?.output_tokens ?? NaN),
  };
}

/** @param {Record<string, unknown>} event */
function errorTexts(event) {
  const texts = [];
  for (const value of /** @type {any[]} */ ([event.result, event.error, event.errors].flat())) {
    if (typeof value === "string" && value) texts.push(value);
    else if (typeof value?.message === "string") texts.push(value.message);
  }
  return texts;
}

/** @param {string} text */
function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** @param {unknown} content */
function readAnswer(content) {
  const text = Array.isArray(content) ? content[0]?.text : content;
  if (typeof text !== "string") return null;
  return parse(text) ?? text;
}

/**
 * Only issued credentials can identify echoes. Rejected inputs can contain arbitrary tokens.
 * @param {unknown} record
 * @param {Set<string|undefined>} tokens
 * @param {(text: string) => string} scrub removes key-shaped secrets and home paths
 */
function redact(record, tokens, scrub) {
  const json = JSON.stringify(record, (key, value) => {
    if (/token$/i.test(key) && typeof value === "string") {
      return "[redacted]";
    }
    return value;
  });
  const cleaned = json.replace(/"(?:[^"\\]|\\.)*"/g, (quoted) => {
    let text = JSON.parse(quoted);
    for (const token of tokens) {
      if (token) text = text.replaceAll(token, "[redacted]");
    }
    return JSON.stringify(scrub(text));
  });
  return JSON.parse(cleaned);
}

/** @param {Map<string,any>} calls @param {any} event @param {string[]} tools @param {(()=>number)|undefined} nextCall */
function collect(calls, event, tools, nextCall) {
  if (!Array.isArray(event?.message?.content)) return;
  for (const block of event.message.content) {
    if (event.type === "assistant" && block?.type === "tool_use" && tools.includes(block.name)) {
      calls.set(block.id, {
        name: block.name.slice(prefix.length),
        input: block.input,
        answer: null,
        error: false,
      });
    }
    if (event.type === "user" && block?.type === "tool_result") {
      const call = calls.get(block.tool_use_id);
      if (call) {
        if (nextCall) call.order = nextCall();
        call.answer = readAnswer(block.content);
        call.error = block.is_error === true || call.answer?.ok === false;
      }
    }
  }
}

/** Read the same tool pairs the recorder counted, from a player's redacted transcript.
 * @param {string} text @param {string[]} names */
export function recordedCalls(text, names) {
  const calls = new Map();
  const tools = recordedTools(names);
  for (const line of text.split("\n")) collect(calls, parse(line), tools, undefined);
  return [...calls.values()];
}
