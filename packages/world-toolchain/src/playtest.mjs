import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { livingPrompt, livingTools, playClaude } from "./claude.mjs";
import { groupPlaytest } from "./group-playtest.mjs";
import { readVisitorPolicy } from "./perception-check.mjs";

/** @param {string} value */
function positive(value) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

/** @param {string[]} args */
function options(args) {
  try {
    const {
      values: { app, pack, runs = "1", "time-limit": timeLimit = "600" },
    } = parseArgs({
      args,
      options: {
        app: { type: "string" },
        pack: { type: "string" },
        runs: { type: "string" },
        "time-limit": { type: "string" },
      },
    });
    if (app === "claude-code" && pack && positive(runs) && positive(timeLimit)) {
      return { app, pack, runs: Number(runs), limit: Number(timeLimit) * 1000 };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export class WorldStartError extends Error {}

/**
 * @param {{won:boolean, exitCode:number|null, exitSignal:string|null, spawnError:string|null,
 *   diagnostics:{reported:string, stderr:string, resultError:boolean}, detail:string}} agent
 * @param {{interrupted:boolean, timedOut:boolean}} ending
 */
export function classify(agent, { interrupted, timedOut }) {
  if (agent.won) return { outcome: "won", failure: null };
  const failed = (/** @type {string} */ reason) => ({
    outcome: "failed",
    failure: {
      reason,
      exitCode: agent.exitCode,
      signal: agent.exitSignal,
      spawnError: agent.spawnError,
      detail: agent.detail,
    },
  });
  if (interrupted) return failed("interrupted");
  if (timedOut) return { outcome: "timed-out", failure: null };
  const { reported, stderr, resultError } = agent.diagnostics;
  const text = `${reported} ${stderr}`;
  const abnormal = agent.exitCode !== 0 || agent.exitSignal !== null;
  if (
    agent.spawnError === "ENOENT" ||
    agent.exitCode === 127 ||
    (abnormal && /not installed|command not found/i.test(text))
  ) {
    return failed("not-installed");
  }
  if (
    (reported || abnormal) &&
    /usage limit|rate limit|rate_limit|credit balance|log ?in|\/login|api key|oauth|authenticat|unauthori[sz]ed|forbidden/i.test(
      text,
    )
  ) {
    return failed("refused");
  }
  // An error result means the session stopped early, even when the process exits zero.
  if (abnormal || agent.spawnError || resultError) return failed("exited");
  return { outcome: "played", failure: null };
}

/** @param {{outcome:string, failure:{reason:string, exitCode:number|null, signal?:string|null, spawnError?:string|null, detail:string}|null}} result */
export function describe({ outcome, failure }) {
  if (outcome === "won") return "won";
  if (outcome === "played") return "played without winning";
  if (outcome === "timed-out") return "ran out of time";
  const reason = failure?.reason;
  const words =
    reason === "not-installed"
      ? "not installed"
      : reason === "refused"
        ? "refused for login or usage"
        : reason === "world-not-started"
          ? "the world did not start"
          : reason === "interrupted"
            ? "interrupted"
            : failure?.exitCode != null
              ? `exited with code ${failure.exitCode}`
              : failure?.signal
                ? `exited on ${failure.signal}`
                : failure?.spawnError
                  ? `could not start: ${failure.spawnError}`
                  : "exited";
  return `agent failed (${words})${failure?.detail ? `: ${failure.detail}` : ""}`;
}

/**
 * @param {{origin:string, owner:{credential:string}, scope:{tenantId:string}}} ready
 * @param {{timelineId:string,spaceId:string}|undefined} world
 * @param {string} gameId
 * @param {AbortSignal} signal
 */
async function gameTotal(ready, gameId, signal, world) {
  const response = await fetch(
    new URL(
      world
        ? "/v1/runtime/model-costs/query"
        : `/v1/private-games/${encodeURIComponent(gameId)}/costs`,
      ready.origin,
    ),
    {
      headers: {
        authorization: `Bearer ${ready.owner.credential}`,
        "content-type": "application/json",
      },
      ...(world && {
        method: "POST",
        body: JSON.stringify({
          version: 1,
          tenantId: ready.scope.tenantId,
          worldId: gameId,
          timelineId: world.timelineId,
          spaceId: world.spaceId,
          fromMs: 0,
          // The inspector excludes the upper endpoint. Include this millisecond.
          toMs: Date.now() + 1,
          groupBy: "world",
        }),
      }),
      signal,
      redirect: "error",
    },
  );
  if (!response.ok) return null;
  const costs = await response.json();
  return costs && typeof costs === "object" && "total" in costs ? (costs.total ?? null) : null;
}

const WORLD_START_LIMIT = 10 * 60_000;

/**
 * Starts a disposable `world dev` for the pack, with its own state and without the agent's or
 * the gateway's keys unless `env` puts one back, and reads its ready line. close() stops it and
 * removes its state.
 * @param {string} pack
 * @param {AbortSignal} interrupt stops the world when aborted
 * @param {{args?: string[], env?: NodeJS.ProcessEnv}} [options] extra world dev flags and environment
 * @returns {Promise<{ready:any, secrets:string[], close:() => Promise<void>}>}
 */
export async function startWorld(pack, interrupt, { args = [], env: extra = {} } = {}) {
  // world dev normally retains private games between launches.
  const state = await mkdtemp(join(tmpdir(), "clockgrove-playtest-"));
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, XDG_STATE_HOME: state };
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  delete env.ANTHROPIC_API_KEY;
  delete env.VERCEL_AI_GATEWAY_API_KEY;
  /** @type {(() => Promise<void>) | undefined} */
  let close;
  try {
    const world = spawn(
      process.execPath,
      [process.argv[1], "world", "dev", "--pack", pack, "--port", "0", ...args],
      { env: { ...env, ...extra }, stdio: ["ignore", "pipe", "ignore"] },
    );
    const closed = new Promise((resolve) => world.once("close", resolve));
    const stop = () => !world.killed && world.kill("SIGTERM");
    // Start-up keeps its own bound; --time-limit bounds only the agent sessions.
    const starting = AbortSignal.any([interrupt, AbortSignal.timeout(WORLD_START_LIMIT)]);
    starting.addEventListener("abort", stop, { once: true });
    interrupt.addEventListener("abort", stop, { once: true });
    close = async () => {
      starting.removeEventListener("abort", stop);
      interrupt.removeEventListener("abort", stop);
      stop();
      await closed;
      await rm(state, { recursive: true, force: true });
    };
    /** @type {any} */
    let ready;
    try {
      starting.throwIfAborted();
      const lines = createInterface({ input: world.stdout });
      const line = await Promise.race([
        lines[Symbol.asyncIterator]()
          .next()
          .then(({ value }) => value),
        new Promise((_, reject) => world.once("error", reject)),
      ]);
      if (!line) throw new Error("World exited before ready");
      ready = JSON.parse(line);
      if (typeof ready?.mcpUrl !== "string") throw new Error("World ready line is incomplete");
    } catch (error) {
      throw new WorldStartError("World did not start", { cause: error });
    } finally {
      starting.removeEventListener("abort", stop);
    }
    const secrets = [
      ready.owner.credential,
      ready.player.credential,
      ready.author?.credential,
    ].filter(Boolean);
    return { ready, secrets, close };
  } catch (error) {
    if (close) await close();
    else await rm(state, { recursive: true, force: true });
    throw error;
  }
}

/** The name golden.mjs starts its replay worlds by. */
export const openWorld = startWorld;

/** @param {string} pack @param {AbortSignal} interrupt @param {number} limit */
async function attempt(pack, interrupt, limit) {
  const { ready, secrets, close } = await startWorld(pack, interrupt);
  try {
    const policy = await readVisitorPolicy(pack);
    const living = policy?.livingOnly === true;
    const agentTimeout = AbortSignal.timeout(limit);
    const {
      agent,
      gameIds,
      diagnostics,
      detail,
      exitSignal,
      spawnError,
      exitCode,
      events: _events,
      toolErrors: _toolErrors,
      resultSubtype: _resultSubtype,
      ...result
    } = await playClaude({
      url: ready.mcpUrl,
      ...(living && {
        tools: livingTools,
        prompt: livingPrompt + " Solve the game and maximize your score. Stop when you win.",
      }),
      signal: AbortSignal.any([interrupt, agentTimeout]),
      secrets,
    });
    const verdict = classify(
      { won: result.won, exitCode, exitSignal, spawnError, diagnostics, detail },
      { interrupted: interrupt.aborted, timedOut: agentTimeout.aborted },
    );
    if (living && result.score !== null && policy.games?.length === 1) {
      const points = policy.games[0].score?.points;
      if (points)
        result.maximumScore = points.reduce(
          (/** @type {number} */ sum, /** @type {any} */ point) => sum + point.worth,
          0,
        );
    }
    const games = [];
    for (const gameId of gameIds) {
      const costSignal = AbortSignal.any([interrupt, AbortSignal.timeout(limit)]);
      const world = result.calls.find(
        (/** @type {any} */ call) =>
          call.name === "play_start" && call.answer?.world?.worldId === gameId,
      )?.answer.world;
      const total = await gameTotal(ready, gameId, costSignal, world).catch(() => null);
      games.push({ gameId, world: total });
    }
    return {
      result: {
        ...result,
        gameId: games[0]?.gameId ?? null,
        games,
        costs: { agent, world: games[0]?.world ?? null, judges: [] },
        pack: { id: ready.pack.id, version: ready.pack.version },
        ...verdict,
      },
    };
  } finally {
    await close();
  }
}

/** @param {string[]} args */
export async function playtest(args) {
  if (args[0] === "cost") return (await import("./playtest-cost.mjs")).playtestCost(args.slice(1));
  if (args[0] === "compare")
    return (await import("./playtest-compare.mjs")).playtestCompare(args.slice(1));
  if (args[0] === "judge")
    return (await import("./playtest-judge.mjs")).playtestJudge(args.slice(1));
  if (args[0] === "save") return (await import("./golden.mjs")).saveGolden(args.slice(1));
  if (args[0] === "replay") return (await import("./golden.mjs")).replayGoldens(args.slice(1));
  if (args.some((arg) => arg === "--goals" || arg.startsWith("--goals=")))
    return groupPlaytest(args);
  const config = options(args);
  if (!config) {
    console.error(
      [
        "Usage: clockgrove world playtest --pack <directory> --app claude-code [--runs N] [--time-limit SECONDS]",
        "       clockgrove world playtest save --pack <directory> --record <file> [--name <name>] [--wording STEP=TEXT ...]",
        "       clockgrove world playtest replay --pack <directory> [--live --repeats N]",
      ].join("\n"),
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
      const { result } = await attempt(config.pack, interrupt.signal, config.limit).catch(
        (error) => {
          const started = !(error instanceof WorldStartError);
          if (started && !interrupt.signal.aborted) {
            console.error("The playtest stopped unexpectedly after the world started.");
          }
          const reason = interrupt.signal.aborted
            ? "interrupted"
            : started
              ? "exited"
              : "world-not-started";
          return {
            result: {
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
              outcome: "failed",
              failure: { reason, exitCode: null, signal: null, spawnError: null, detail: "" },
            },
          };
        },
      );
      const runId = randomUUID();
      const record = { setId, runId, app: config.app, toolchainVersion, ...result };
      await writeFile(join("playtests", `${runId}.json`), `${JSON.stringify(record, null, 2)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
      if (result.won) wins++;
      process.stdout.write(
        `Run ${run}: ${describe(result)}, score ${result.score ?? "?"}/${result.maximumScore ?? "?"}, ${result.actions} action calls\n`,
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
