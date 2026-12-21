import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const tools = ["mcp__world__start_game", "mcp__world__look", "mcp__world__act"];
const prompt =
  "Play this world unaided. Call start_game once. Use its gameId and token for look and act, using only ids from look. Explore, solve the game and maximize the score. Stop when you win.";

/** @param {{url:string, signal:AbortSignal, secrets:string[]}} options */
export async function playClaude({ url, signal, secrets }) {
  const home = await mkdtemp(join(tmpdir(), "clockgrove-claude-"));
  const { PATH, CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY } = process.env;
  try {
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
        JSON.stringify({ disableAllHooks: true, disableClaudeAiConnectors: true }),
        "--strict-mcp-config",
        "--mcp-config",
        JSON.stringify({ mcpServers: { world: { type: "http", url } } }),
        "--tools",
        "",
        "--permission-mode",
        "dontAsk",
        "--allowedTools",
        ...tools,
        "--",
        prompt,
      ],
      {
        cwd: home,
        stdio: ["ignore", "pipe", "ignore"],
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
    const finished = new Promise((resolve) => {
      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
    });
    const calls = new Map();
    let model = null;
    let agent = null;
    for await (const line of createInterface({ input: child.stdout })) {
      const event = parse(line);
      if (event?.type === "result") agent = agentTotal(event);
      if (event?.type === "assistant" && typeof event.message?.model === "string")
        model = event.message.model;
      if (!Array.isArray(event?.message?.content)) continue;
      for (const block of event.message.content) {
        if (
          event.type === "assistant" &&
          block?.type === "tool_use" &&
          tools.includes(block.name)
        ) {
          calls.set(block.id, {
            name: block.name.slice("mcp__world__".length),
            input: block.input,
            answer: null,
          });
        }
        if (event.type === "user" && block?.type === "tool_result") {
          const call = calls.get(block.tool_use_id);
          if (call) call.answer = readAnswer(block.content);
        }
      }
    }
    const completed = await finished;
    const credentials = new Set([...secrets, CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY]);
    let actions = 0;
    let last;
    const gameIds = new Set();
    for (const call of calls.values()) {
      if (call.name === "start_game" && typeof call.answer?.token === "string") {
        credentials.add(call.answer.token);
        if (typeof call.answer.gameId === "string") gameIds.add(call.answer.gameId);
      }
      if (call.name === "act") actions++;
      const answer = call.answer?.answer ?? call.answer;
      if (answer?.outcome === "playing" || answer?.outcome === "won") last = answer;
    }
    return {
      agent,
      ...redact({ model, gameIds: [...gameIds], calls: [...calls.values()] }, credentials),
      harnessCompleted: completed,
      actions,
      won: last?.outcome === "won",
      score: Number.isFinite(last?.score) ? last.score : null,
      maximumScore: Number.isFinite(last?.maximumScore) ? last.maximumScore : null,
    };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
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
  // The guest server appends a second text block on victory. Claude can flatten them.
  const text = Array.isArray(content) ? content[0]?.text : content;
  if (typeof text !== "string") return null;
  return parse(text.replace(/\s*You have won\.$/u, "")) ?? text;
}

/**
 * Only issued credentials can identify echoes. Rejected inputs can contain arbitrary tokens.
 * @param {unknown} record
 * @param {Set<string|undefined>} tokens
 */
function redact(record, tokens) {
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
    return JSON.stringify(text);
  });
  return JSON.parse(cleaned);
}
