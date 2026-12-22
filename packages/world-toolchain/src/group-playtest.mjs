import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { playClaude } from "./claude.mjs";
import { reachedIn, stopHookSource } from "./goal-reach.mjs";
import { checkPerception, packVocabulary, readVisitorPolicy } from "./perception-check.mjs";
import { classify, describe, startWorld, WorldStartError } from "./playtest.mjs";

const usage =
  "Usage: clockgrove world playtest --pack <directory> --app claude-code --goals <file.json> --players N [--shared] [--steps N] [--time-limit SECONDS]";
const privateTools = ["start_game", "look", "act"];
const sharedTools = [
  "shared_join",
  "shared_look",
  "shared_go",
  "shared_say",
  "shared_attempt",
  "shared_emote",
  "shared_whisper",
  "shared_wait",
  "shared_retry",
  "shared_open",
];

/** @typedef {{goal:string, reach:import("./goal-reach.mjs").Reach}} Goal */

/** @param {string} value */
function positive(value) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

/** @param {string[]} args */
function options(args) {
  try {
    const { values } = parseArgs({
      args,
      options: {
        app: { type: "string" },
        pack: { type: "string" },
        goals: { type: "string" },
        players: { type: "string" },
        shared: { type: "boolean" },
        steps: { type: "string" },
        runs: { type: "string" },
        "time-limit": { type: "string" },
      },
    });
    const { app, pack, goals, players, steps = "40", "time-limit": timeLimit = "600" } = values;
    if (
      values.runs === undefined &&
      app === "claude-code" &&
      pack &&
      goals &&
      players !== undefined &&
      positive(players) &&
      positive(steps) &&
      positive(timeLimit)
    ) {
      return {
        app,
        pack,
        goals,
        players: Number(players),
        shared: values.shared === true,
        steps: Number(steps),
        timeLimit: Number(timeLimit),
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the goals file. Each goal needs a criterion the harness can evaluate: a place in the
 * pack's visitor policy, or a win.
 * @param {string} file
 * @param {any} policy the pack's visitor policy
 * @returns {Promise<Goal[]|undefined>}
 */
async function readGoals(file, policy) {
  let list;
  try {
    list = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
  if (!Array.isArray(list) || list.length === 0) return undefined;
  const spaces = Array.isArray(policy?.spaces) ? policy.spaces : [];
  /** @type {Goal[]} */
  const goals = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    if (typeof item.goal !== "string" || !item.goal.trim()) return undefined;
    const { reach } = item;
    const keys = reach && typeof reach === "object" ? Object.keys(reach) : [];
    if (keys.length === 1 && reach.won === true) {
      goals.push({ goal: item.goal, reach: { won: true } });
      continue;
    }
    const index = spaces.findIndex((/** @type {any} */ space) => space?.id === reach?.place);
    if (keys.length !== 1 || typeof reach.place !== "string" || index < 0) return undefined;
    const { name } = spaces[index];
    goals.push({
      goal: item.goal,
      reach: {
        place: reach.place,
        // A private game shows a place by its position in the pack, never its id.
        ids: [reach.place, `visitor-place-${index}`],
        name: typeof name === "string" ? name : null,
      },
    });
  }
  return goals;
}

/** @param {string} goal @param {boolean} shared @param {boolean} odd */
function promptFor(goal, shared, odd) {
  const start = shared
    ? "Play this world's shared space unaided, beside other players. Call shared_join once without a token and pass the token it returns to every later shared call. Use only ids from shared_look and the suggestions you are given."
    : "Play this world unaided. Call start_game once. Use its gameId and token for look and act, using only ids from look.";
  const oddText = shared
    ? "Also try several odd actions this world does not model, in your own words with shared_attempt, and see how the world answers."
    : 'Also try several odd actions this world does not model, in your own words with act and an action of kind "attempt", and see how the world answers.';
  return [
    start,
    `Your goal: ${goal}`,
    "Stop as soon as you have reached your goal.",
    ...(odd ? [oddText] : []),
  ].join("\n\n");
}

/**
 * Calls visit for every property and array element of value, depth first.
 * @param {unknown} value
 * @param {(key:string, value:unknown) => void} visit
 */
function walk(value, visit) {
  if (!value || typeof value !== "object") return;
  const entries = Array.isArray(value)
    ? value.map((item, i) => [String(i), item])
    : Object.entries(value);
  for (const [key, item] of entries) {
    visit(key, item);
    walk(item, visit);
  }
}

/**
 * @param {Goal["reach"]} reach
 * @param {{answer:unknown}[]} calls
 */
function reachedGoal(reach, calls) {
  return calls.some(({ answer }) => reachedIn(reach, answer));
}

/**
 * @param {any} session
 * @param {boolean} reached
 * @param {{interrupted:boolean, timedOut:boolean}} ending
 * @returns {{outcome:string, failure:any}}
 */
function outcomeOf(session, reached, ending) {
  if (reached === true) return { outcome: "reached", failure: null };
  const verdict = classify({ ...session, won: false }, ending);
  // A session cut off by --max-turns ends in an error result; that is the step limit, not a crash.
  if (
    session.resultSubtype === "error_max_turns" &&
    (verdict.outcome === "played" || verdict.failure?.reason === "exited")
  ) {
    return { outcome: "step-limit", failure: null };
  }
  if (verdict.outcome === "played") return { outcome: "stopped", failure: null };
  return verdict;
}

/** @param {{outcome:string, failure:any}} result */
function words(result) {
  if (result.outcome === "reached") return "reached";
  if (result.outcome === "stopped") return "stopped";
  if (result.outcome === "step-limit") return "hit the step limit";
  return describe(result);
}

/** @param {number} n @param {string} noun */
function plural(n, noun) {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** @param {string[]} args */
export async function groupPlaytest(args) {
  const config = options(args);
  if (!config) {
    console.error(usage);
    return 2;
  }
  let policy;
  try {
    policy = await readVisitorPolicy(config.pack);
  } catch {
    console.error("Could not read the pack manifest or its visitor policy.");
    return 1;
  }
  const goals = await readGoals(config.goals, policy);
  if (!goals) {
    console.error(
      'The goals file must be a JSON array of {"goal": text, "reach": {"place": id of a space in the visitor policy} or {"won": true}}.',
    );
    return 2;
  }
  const interrupt = new AbortController();
  const stop = () => interrupt.abort();
  const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
  for (const signal of signals) process.on(signal, stop);
  try {
    let toolchainVersion;
    let pack;
    let vocabulary;
    try {
      toolchainVersion = JSON.parse(
        await readFile(new URL("../package.json", import.meta.url), "utf8"),
      ).version;
      const { id, version } = JSON.parse(
        await readFile(join(config.pack, "manifest.json"), "utf8"),
      );
      pack = { id, version };
      vocabulary = packVocabulary(policy);
    } catch {
      console.error("Could not read the pack manifest or its visitor policy.");
      return 1;
    }
    let world;
    try {
      world = await startWorld(config.pack, interrupt.signal);
    } catch (error) {
      console.error(
        error instanceof WorldStartError && !interrupt.signal.aborted
          ? "The world did not start, so no player ran."
          : "The playtest was interrupted before any player ran.",
      );
      return 1;
    }
    const setId = randomUUID();
    const directory = join("playtests", setId);
    const mode = config.shared ? "shared" : "private";
    let sessions;
    try {
      await mkdir(directory, { recursive: true });
      sessions = await Promise.all(
        Array.from({ length: config.players }, async (_, index) => {
          const player = index + 1;
          const goalIndex = index % goals.length;
          const { goal, reach } = goals[goalIndex];
          const odd = player === 1;
          const timeout = AbortSignal.timeout(config.timeLimit * 1000);
          const started = performance.now();
          /** @type {any} */
          let session;
          try {
            session = await playClaude({
              url: world.ready.mcpUrl,
              signal: AbortSignal.any([interrupt.signal, timeout]),
              secrets: world.secrets,
              tools: config.shared ? sharedTools : privateTools,
              prompt: promptFor(goal, config.shared, odd),
              maxTurns: config.steps,
              // The session ends at the call that reaches the goal, so the player changes
              // nothing in the world after it.
              stopHook: stopHookSource(reach),
            });
          } catch {
            session = null;
          }
          const timeMs = Math.round(performance.now() - started);
          const transcript = `player-${player}.jsonl`;
          const events = session?.events ?? [];
          await writeFile(
            join(directory, transcript),
            events.map((/** @type {unknown} */ event) => `${JSON.stringify(event)}\n`).join(""),
            { flag: "wx", mode: 0o600 },
          );
          return {
            player,
            runId: randomUUID(),
            goalIndex,
            goal,
            reach,
            odd,
            session,
            timeMs,
            transcript,
            interrupted: interrupt.signal.aborted,
            timedOut: timeout.aborted,
          };
        }),
      );
    } finally {
      await world.close();
    }
    const players = sessions.map((entry) => {
      const { session } = entry;
      const calls = session?.calls ?? [];
      const reached = reachedGoal(entry.reach, calls);
      const verdict = session
        ? outcomeOf(session, reached, entry)
        : {
            outcome: "failed",
            failure: {
              reason: entry.interrupted ? "interrupted" : "exited",
              exitCode: null,
              signal: null,
              spawnError: null,
              detail: "",
            },
          };
      const joined = calls.find(
        (/** @type {any} */ call) =>
          call.name === "shared_join" && typeof call.answer?.personaId === "string",
      );
      const agent = session?.agent ?? null;
      return {
        player: entry.player,
        runId: entry.runId,
        goal: entry.goal,
        reach: "won" in entry.reach ? entry.reach : { place: entry.reach.place },
        odd: entry.odd,
        personaId: joined ? joined.answer.personaId : null,
        outcome: verdict.outcome,
        reached,
        failure: verdict.failure,
        toolCalls: calls.length,
        toolErrors: session?.toolErrors ?? 0,
        tokens: agent ? { input: agent.inputTokens, output: agent.outputTokens } : null,
        timeMs: entry.timeMs,
        costMicrousd: agent && agent.unknownCalls === 0 ? agent.knownCostMicrousd : null,
        model: session?.model ?? null,
        transcript: entry.transcript,
        goalIndex: entry.goalIndex,
        calls,
      };
    });
    const report = {
      setId,
      app: config.app,
      toolchainVersion,
      pack,
      mode,
      steps: config.steps,
      timeLimitSeconds: config.timeLimit,
      players: players.map(({ goalIndex: _goalIndex, calls, ...player }) => ({
        ...player,
        others: players
          .filter((other) => other.player !== player.player && other.personaId)
          .map((other) => seen(other, calls)),
      })),
      violations: checkPerception({ vocabulary, players }),
    };
    const reportPath = join(directory, "report.json");
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    const lines = [];
    for (const [index, player] of report.players.entries()) {
      const tokens =
        player.tokens && player.tokens.input !== null && player.tokens.output !== null
          ? `${player.tokens.input + player.tokens.output} tokens`
          : "unknown tokens";
      const cost =
        player.costMicrousd === null
          ? "unknown cost"
          : `$${(player.costMicrousd / 1_000_000).toFixed(6)}`;
      lines.push(
        `Player ${player.player} (goal ${players[index].goalIndex + 1}${player.odd ? ", odd actions" : ""}): ${words(player)}, ${plural(player.toolCalls, "tool call")}, ${plural(player.toolErrors, "tool error")}, ${tokens}, ${Math.round(player.timeMs / 1000)} s, ${cost}`,
      );
      for (const other of player.others) {
        if (!other.seenInCalls.length && !other.perceived.length) continue;
        lines.push(
          `  saw Player ${other.player} in ${plural(other.seenInCalls.length, "call")}, ${plural(other.perceived.length, "perception")}`,
        );
      }
    }
    for (const v of report.violations) {
      lines.push(
        `Violation: player ${v.player} run ${v.runId} call ${v.call} (${v.tool}) named ${v.id}${v.name === null ? "" : ` ${JSON.stringify(v.name)}`} in ${v.field}`,
      );
    }
    lines.push(`Report: ${reportPath}`);
    process.stdout.write(`${lines.join("\n")}\n`);
    const failed = report.players.some(({ outcome }) => outcome === "failed");
    return failed || report.violations.length || interrupt.signal.aborted ? 1 : 0;
  } catch {
    console.error("Could not save the playtest transcripts or report.");
    return 1;
  } finally {
    for (const signal of signals) process.off(signal, stop);
  }
}

/**
 * What one player's answers showed of another player.
 * @param {{player:number, personaId:string|null}} other
 * @param {{answer:unknown}[]} calls
 */
function seen(other, calls) {
  const personaId = /** @type {string} */ (other.personaId);
  /** @type {number[]} */
  const seenInCalls = [];
  /** @type {string[]} */
  const perceived = [];
  calls.forEach(({ answer }, index) => {
    let listed = false;
    walk(answer, (key, value) => {
      if (key === "people" && Array.isArray(value))
        listed ||= value.some((person) => person?.id === personaId);
      if (key === "perceived" && Array.isArray(value))
        for (const line of value)
          if (typeof line === "string" && line.includes(personaId)) perceived.push(line);
      // The world quotes what others said apart from its descriptions, under its speaker, with
      // its kind: said aloud, whispered or emoted.
      if (key === "speech" && Array.isArray(value))
        for (const said of value)
          if (said?.speaker?.id === personaId && typeof said.text === "string")
            perceived.push(`${personaId} ${spokenVerb(said.kind)}: ${said.text}`);
    });
    if (listed) seenInCalls.push(index + 1);
  });
  return { player: other.player, personaId, seenInCalls, perceived };
}

/** @param {unknown} kind the world's speech kind */
function spokenVerb(kind) {
  if (kind === "say") return "said";
  if (kind === "whisper") return "whispered";
  if (kind === "emote") return "emoted";
  return typeof kind === "string" && kind ? kind : "said";
}
