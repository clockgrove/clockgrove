import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { playClaude } from "./claude.mjs";

/** @param {string[]} args */
function options(args) {
  try {
    const {
      values: { app, pack, runs = "1" },
    } = parseArgs({
      args,
      options: { app: { type: "string" }, pack: { type: "string" }, runs: { type: "string" } },
    });
    if (
      app === "claude-code" &&
      pack &&
      /^[1-9]\d*$/.test(runs) &&
      Number.isSafeInteger(Number(runs))
    ) {
      return { app, pack, runs: Number(runs) };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param {{origin:string, owner:{credential:string}}} ready
 * @param {string} gameId
 * @param {AbortSignal} signal
 */
async function gameTotal(ready, gameId, signal) {
  const response = await fetch(
    new URL(`/v1/private-games/${encodeURIComponent(gameId)}/costs`, ready.origin),
    {
      headers: { authorization: `Bearer ${ready.owner.credential}` },
      signal,
      redirect: "error",
    },
  );
  if (!response.ok) return null;
  const costs = await response.json();
  return costs && typeof costs === "object" && "total" in costs ? (costs.total ?? null) : null;
}

/** @param {string} pack @param {AbortSignal} signal */
async function attempt(pack, signal) {
  // world dev normally retains private games between launches.
  const state = await mkdtemp(join(tmpdir(), "clockgrove-playtest-"));
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, XDG_STATE_HOME: state };
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  delete env.ANTHROPIC_API_KEY;
  delete env.VERCEL_AI_GATEWAY_API_KEY;
  try {
    const world = spawn(
      process.execPath,
      [process.argv[1], "world", "dev", "--pack", pack, "--port", "0"],
      {
        env,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const closed = new Promise((resolve) => world.once("close", resolve));
    const stop = () => !world.killed && world.kill("SIGTERM");
    signal.addEventListener("abort", stop, { once: true });
    try {
      signal.throwIfAborted();
      const lines = createInterface({ input: world.stdout });
      const line = await Promise.race([
        lines[Symbol.asyncIterator]()
          .next()
          .then(({ value }) => value),
        new Promise((_, reject) => world.once("error", reject)),
      ]);
      if (!line) throw new Error("World exited before ready");
      const ready = JSON.parse(line);
      const { agent, gameIds, ...result } = await playClaude({
        url: ready.mcpUrl,
        signal,
        secrets: [ready.owner.credential, ready.player.credential, ready.author?.credential].filter(
          Boolean,
        ),
      });
      const games = [];
      for (const gameId of gameIds) {
        const total = await gameTotal(ready, gameId, signal).catch(() => null);
        games.push({ gameId, world: total });
      }
      return {
        ...result,
        gameId: games[0]?.gameId ?? null,
        games,
        costs: { agent, world: games[0]?.world ?? null, judges: [] },
        pack: { id: ready.pack.id, version: ready.pack.version },
      };
    } finally {
      signal.removeEventListener("abort", stop);
      stop();
      await closed;
    }
  } finally {
    await rm(state, { recursive: true, force: true });
  }
}

/** @param {string[]} args */
export async function playtest(args) {
  if (args[0] === "cost") return (await import("./playtest-cost.mjs")).playtestCost(args.slice(1));
  if (args[0] === "compare")
    return (await import("./playtest-compare.mjs")).playtestCompare(args.slice(1));
  const config = options(args);
  if (!config) {
    console.error(
      "Usage: clockgrove world playtest --pack <directory> --app claude-code [--runs N]",
    );
    return 2;
  }
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
  for (const signal of signals) process.on(signal, stop);
  try {
    const toolchainVersion = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ).version;
    const { id, version } = JSON.parse(await readFile(join(config.pack, "manifest.json"), "utf8"));
    await mkdir("playtests", { recursive: true });
    const setId = randomUUID();
    let wins = 0;
    for (let run = 1; run <= config.runs && !interrupt.signal.aborted; run++) {
      // Limit unattended model spend on a small adventure to ten minutes per attempt.
      const signal = AbortSignal.any([interrupt.signal, AbortSignal.timeout(10 * 60_000)]);
      const result = await attempt(config.pack, signal).catch(() => {
        console.error("Could not complete playtest. Check world dev and Claude Code setup.");
        return {
          pack: { id, version },
          model: null,
          gameId: null,
          games: [],
          costs: { agent: null, world: null, judges: [] },
          calls: [],
          harnessCompleted: false,
          won: false,
          score: null,
          maximumScore: null,
          actions: 0,
        };
      });
      const runId = randomUUID();
      const record = { setId, runId, app: config.app, toolchainVersion, ...result };
      await writeFile(join("playtests", `${runId}.json`), `${JSON.stringify(record, null, 2)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
      if (result.won) wins++;
      process.stdout.write(
        `Run ${run}: ${result.won ? "won" : "not won"}, score ${result.score ?? "?"}/${result.maximumScore ?? "?"}, ${result.actions} action calls\n`,
      );
    }
    return wins && !interrupt.signal.aborted ? 0 : 1;
  } catch {
    console.error("Could not read the pack manifest or save playtest records.");
    return 1;
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}
