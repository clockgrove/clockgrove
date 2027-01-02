import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { livingPrompt, livingTools, playClaude, recordedCalls } from "./claude.mjs";
import { goalProgress, notRuled, stopHookSource } from "./goal-reach.mjs";
import { checkPerception, packVocabulary, readVisitorPolicy } from "./perception-check.mjs";
import { classify, describe, startWorld, WorldStartError } from "./playtest.mjs";

const usage =
  "Usage: clockgrove world playtest --pack <directory> --app claude-code --goals <file.json> --players N [--shared] [--steps N] [--time-limit SECONDS] [--spend-cap DOLLARS]";
const townTools = ["play_join", "play_look", "play_act", "play_games", "play_why"];

/** @typedef {{goal:string, parts:import("./goal-reach.mjs").Parts}} Goal */

/** @param {string} value */
function positive(value) {
  return /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
}

/**
 * Microdollars in a dollar amount, as world dev reads its --spend-cap; undefined unless positive.
 * @param {string} value
 */
function microdollars(value) {
  if (!/^(?:[0-9]+|[0-9]*\.[0-9]{1,6})$/u.test(value)) return undefined;
  const [whole = "", fraction = ""] = value.split(".");
  const amount = Number(`${whole || "0"}${fraction.padEnd(6, "0")}`);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : undefined;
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
        "spend-cap": { type: "string" },
      },
    });
    const { app, pack, goals, players, steps = "40", "time-limit": timeLimit = "600" } = values;
    const spendCap = values["spend-cap"];
    const capMicrousd = spendCap === undefined ? undefined : microdollars(spendCap);
    if (
      (spendCap === undefined || capMicrousd !== undefined) &&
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
        spendCap:
          spendCap === undefined || capMicrousd === undefined
            ? undefined
            : { dollars: spendCap, capMicrousd },
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the goals file. Each goal names at least one part the harness can evaluate: a place in
 * the pack's visitor policy or a win, talking with someone, waiting turns, trying odd actions.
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
  const allowed = ["goal", "reach", "talk", "stay", "odd"];
  /** @type {Goal[]} */
  const goals = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    if (Object.keys(item).some((key) => !allowed.includes(key))) return undefined;
    if (typeof item.goal !== "string" || !item.goal.trim()) return undefined;
    /** @type {import("./goal-reach.mjs").Parts} */
    const parts = {};
    if ("reach" in item) {
      const { reach } = item;
      const keys = reach && typeof reach === "object" ? Object.keys(reach) : [];
      if (keys.length === 1 && reach.won === true) parts.reach = { won: true };
      else {
        const index = spaces.findIndex((/** @type {any} */ space) => space?.id === reach?.place);
        if (keys.length !== 1 || typeof reach.place !== "string" || index < 0) return undefined;
        const { name } = spaces[index];
        parts.reach = {
          place: reach.place,
          name: typeof name === "string" ? name : null,
        };
      }
    }
    if ("talk" in item) {
      if (item.talk !== true) return undefined;
      parts.talk = true;
    }
    for (const key of /** @type {const} */ (["stay", "odd"])) {
      if (!(key in item)) continue;
      if (!Number.isSafeInteger(item[key]) || item[key] < 1) return undefined;
      parts[key] = item[key];
    }
    if (Object.keys(parts).length === 0) return undefined;
    goals.push({ goal: item.goal, parts });
  }
  return goals;
}

/**
 * @param {string} goal
 * @param {import("./goal-reach.mjs").Parts} parts
 * @param {boolean} shared
 * @param {boolean} odd
 */
function promptFor(goal, parts, shared, odd) {
  const start = shared
    ? "Play this world unaided, beside other players. Call play_join once without a token and pass its token to every later call. Use only ids from play_look and the suggestions you are given. Check play_games for your score and ending."
    : livingPrompt;
  const actions = plural(parts.odd ?? 3, "odd action");
  const oddText = `Also try at least ${actions} this world does not model, in your own words with play_act and its words field, and see how the world answers.`;
  const { reach } = parts;
  const needs = [];
  if (reach)
    needs.push("won" in reach ? "you have won" : `you are in ${reach.name ?? reach.place}`);
  if (parts.talk)
    needs.push(
      `you have spoken with another player or a character and heard them answer (with play_act and an action of kind "say", "whisper" or "talk"), then waited to hear answers`,
    );
  if (parts.stay !== undefined)
    needs.push(
      `you have waited ${plural(parts.stay, "turn")}${reach && !("won" in reach) ? " there" : ""} with play_act and an action of kind "wait"`,
    );
  if (parts.odd !== undefined) needs.push(`you have tried at least ${actions}`);
  return [
    start,
    `Your goal: ${goal}`,
    `Your goal is met once all of this has happened: ${needs.join("; ")}. Stop once all of it has happened.`,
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
 * The odd actions a player tried and how the world answered each. A call whose result never came
 * is no attempt; a pending shared attempt takes the answer of the play_act that settles it.
 * @param {import("./goal-reach.mjs").Call[]} calls
 */
export function oddActions(calls) {
  /** @typedef {{call:number, text:string|null, status:string|null, code:string|null, reply:string|null}} Tried */
  /** @type {Tried[]} */
  const tried = [];
  /** @type {Map<string, Tried>} */
  const pending = new Map();
  /** @param {any} outcome */
  const shared = (outcome) => ({
    status: outcome?.status ?? null,
    code: outcome?.code ?? null,
    reply: outcome?.reason ?? outcome?.text ?? null,
  });
  /** @param {Tried} entry @param {any} outcome */
  const awaiting = (entry, outcome) => {
    if (outcome?.status === "pending" && typeof outcome.retry === "string")
      pending.set(outcome.retry, entry);
  };
  calls.forEach(({ name, input, answer, error }, index) => {
    if (error || answer === null || answer === undefined) return;
    const settled = name === "play_act" ? pending.get(input?.retry) : undefined;
    if (settled) {
      Object.assign(settled, shared(answer?.outcome));
      awaiting(settled, answer?.outcome);
      return;
    }
    if (
      name !== "play_act" ||
      (typeof input?.words !== "string" && input?.action?.kind !== "attempt")
    )
      return;
    const text = input?.words ?? input?.action?.text ?? null;
    const entry = { call: index + 1, text, ...shared(answer?.outcome) };
    tried.push(entry);
    awaiting(entry, answer?.outcome);
  });
  // As goalProgress counts them: the world ruled unless the action is still pending or its answer
  // was no ruling on its merits.
  return tried.map((entry) => ({
    ...entry,
    ruled: entry.status !== "pending" && !notRuled({ code: entry.code, reason: entry.reply }),
  }));
}

/**
 * How many odd actions the world answered without a ruling, across every player's attempts: a
 * player with no odd part in its goal may still try one.
 * @param {{oddActions:{ruled:boolean}[]}[]} players
 */
export function oddActionsNotRuled(players) {
  return players.reduce(
    (sum, player) => sum + player.oddActions.filter(({ ruled }) => !ruled).length,
    0,
  );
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

/** @param {import("./goal-reach.mjs").Progress} part */
function partWords(part) {
  const name =
    part.part === "place"
      ? `place ${part.place}`
      : part.part === "won"
        ? "win"
        : part.part === "talk"
          ? "talk"
          : part.part === "stay"
            ? `stay ${part.stayed}/${part.turns} turns`
            : `odd actions ${part.tried}/${part.actions}`;
  const unruled = part.part === "odd" && part.unruled ? `, ${part.unruled} not ruled` : "";
  return `${name}${part.met ? ` (call ${part.call})` : " (not met)"}${unruled}`;
}

/** @param {number} n @param {string} noun */
function plural(n, noun) {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** @param {string[]} args */
export async function groupPlaytest(args) {
  // The key goes to the world alone: no player or hook this process starts inherits it.
  const key = process.env.VERCEL_AI_GATEWAY_API_KEY?.trim();
  delete process.env.VERCEL_AI_GATEWAY_API_KEY;
  const config = options(args);
  if (!config) {
    console.error(usage);
    return 2;
  }
  if (key && !config.spendCap) {
    console.error("VERCEL_AI_GATEWAY_API_KEY requires --spend-cap <dollars>");
    return 2;
  }
  if (!key && config.spendCap) {
    console.error("--spend-cap needs VERCEL_AI_GATEWAY_API_KEY for the referee");
    return 2;
  }
  const { spendCap } = config;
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
      'The goals file must be a JSON array of {"goal": text, "reach"?: {"place": id of a space in the visitor policy} or {"won": true}, "talk"?: true, "stay"?: turns, "odd"?: actions}, each with at least one of reach, talk, stay and odd.',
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
      world = await startWorld(
        config.pack,
        interrupt.signal,
        key && spendCap
          ? { args: ["--spend-cap", spendCap.dollars], env: { VERCEL_AI_GATEWAY_API_KEY: key } }
          : undefined,
      );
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
    let order = 0;
    /** @type {{capMicrousd:number, spentMicrousd:number|null, pricedCalls:number|null, unpricedCalls:number|null, refusedCalls:number|null, worldSpentMicrousd:number|null, code:string|null}|null} */
    let referee = null;
    try {
      await mkdir(directory, { recursive: true });
      sessions = await Promise.all(
        Array.from({ length: config.players }, async (_, index) => {
          const player = index + 1;
          const goalIndex = index % goals.length;
          const { goal } = goals[goalIndex];
          // Player 1 always tries odd actions, several unless its goal says how many.
          const parts =
            player === 1
              ? { ...goals[goalIndex].parts, odd: goals[goalIndex].parts.odd ?? 3 }
              : goals[goalIndex].parts;
          const odd = parts.odd !== undefined;
          const timeout = AbortSignal.timeout(config.timeLimit * 1000);
          const started = performance.now();
          /** @type {any} */
          let session;
          try {
            session = await playClaude({
              url: world.ready.mcpUrl,
              signal: AbortSignal.any([interrupt.signal, timeout]),
              secrets: key ? [...world.secrets, key] : world.secrets,
              tools: config.shared ? townTools : livingTools,
              prompt: promptFor(goal, parts, config.shared, odd),
              maxTurns: config.steps,
              ...(config.shared && { nextCall: () => ++order }),
              // The session ends at the call that meets the goal, so the player changes
              // nothing in the world after it.
              stopHook: stopHookSource(parts),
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
            parts,
            odd,
            session,
            timeMs,
            transcript,
            interrupted: interrupt.signal.aborted,
            timedOut: timeout.aborted,
          };
        }),
      );
      if (spendCap)
        referee = await refereeSpend(world.ready, spendCap.capMicrousd, interrupt.signal);
    } finally {
      await world.close();
    }
    const players = sessions.map((entry) => {
      const { session } = entry;
      const calls = session?.calls ?? [];
      const progress = goalProgress(entry.parts, calls);
      const reached = progress.every((part) => part.met);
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
          call.name === "play_join" && typeof call.answer?.personaId === "string",
      );
      const agent = session?.agent ?? null;
      return {
        player: entry.player,
        runId: entry.runId,
        goal: entry.goal,
        reach: entry.parts.reach
          ? "won" in entry.parts.reach
            ? { won: true }
            : { place: entry.parts.reach.place }
          : null,
        odd: entry.odd,
        parts: progress,
        oddActions: oddActions(calls),
        personaId: joined ? joined.answer.personaId : null,
        score: session?.score ?? null,
        maximumScore: session?.maximumScore ?? null,
        won: session?.won ?? false,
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
    // The transcripts already hold the private answers. Keep only their interleaving.
    const won = config.shared && sessions.some(({ session }) => session?.won);
    const report = {
      ...(won && {
        won,
        callOrder: players
          .flatMap(({ player, calls }) =>
            calls.map((/** @type {any} */ call, /** @type {number} */ index) => ({
              player,
              index,
              order: call.order,
            })),
          )
          .filter((call) => call.order !== undefined)
          .sort((a, b) => a.order - b.order)
          .map(({ player, index }) => [player, index]),
      }),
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
      oddActionsNotRuled: oddActionsNotRuled(players),
      referee,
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
      lines.push(`  goal: ${player.parts.map(partWords).join(", ")}`);
      for (const other of player.others) {
        if (!other.seenInCalls.length && !other.perceived.length) continue;
        lines.push(
          `  saw Player ${other.player} in ${plural(other.seenInCalls.length, "call")}, ${plural(other.perceived.length, "perception")}`,
        );
      }
    }
    if (
      report.players.some(
        (player) => player.oddActions.length || player.parts.some((part) => part.part === "odd"),
      )
    )
      lines.push(`Odd actions not ruled on: ${report.oddActionsNotRuled}`);
    if (referee) {
      const cap = `$${(referee.capMicrousd / 1_000_000).toFixed(6)} cap`;
      const dollars = (/** @type {number} */ micro) => `$${(micro / 1_000_000).toFixed(6)}`;
      lines.push(
        referee.spentMicrousd === null
          ? `Referee: unknown spend of ${cap}`
          : `Referee: ${dollars(referee.spentMicrousd)} spent of ${cap}, ${plural(referee.unpricedCalls ?? 0, "unpriced call")}, ${plural(referee.refusedCalls ?? 0, "refused call")}${referee.worldSpentMicrousd === null ? "" : ` (world ${dollars(referee.worldSpentMicrousd)} held against the cap)`}`,
      );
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
 * What the world's referee spent, by the provider's own figures, apart from the world's session
 * total that the cap holds; nulls when the world did not say.
 * @param {{origin:string, owner:{credential:string}}} ready
 * @param {number} capMicrousd
 * @param {AbortSignal} interrupt
 */
async function refereeSpend(ready, capMicrousd, interrupt) {
  const count = (/** @type {unknown} */ value) =>
    Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0
      ? /** @type {number} */ (value)
      : null;
  /** @param {string} path */
  const read = async (path) => {
    try {
      const response = await fetch(new URL(path, ready.origin), {
        headers: { authorization: `Bearer ${ready.owner.credential}` },
        redirect: "error",
        // Decision: 30 s, the spend host answers from memory.
        signal: AbortSignal.any([interrupt, AbortSignal.timeout(30_000)]),
      });
      return response.ok ? /** @type {any} */ (await response.json()) : null;
    } catch {
      return null;
    }
  };
  const world = await read("/v1/runtime/spend");
  const own = await read("/v1/runtime/spend?for=referee");
  return {
    capMicrousd,
    // Only what the provider priced; a call it never priced is counted, not guessed.
    spentMicrousd: count(own?.pricedMicrousd),
    pricedCalls: count(own?.pricedCalls),
    unpricedCalls: count(own?.unpricedCalls),
    refusedCalls: count(own?.refusedCalls),
    // Everything the world's spend host holds against the cap, unpriced ceilings included.
    worldSpentMicrousd: count(world?.spentMicrousd),
    code: typeof world?.code === "string" ? world.code : null,
  };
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
      // The world tells whom a join or movement is about by personId, whatever its text calls
      // them. Only `items` is read, so play_why's `events` do not count twice.
      if (key === "items" && Array.isArray(value))
        for (const item of value)
          if (item?.personId === personaId && typeof item.text === "string")
            perceived.push(item.text);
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

/** @param {string} directory @param {any} report */
export async function playerCalls(directory, report) {
  const tools = report.mode === "private" ? livingTools : townTools;
  /** @type {any[][]} */
  const players = [];
  for (const { player } of report.players) {
    if (!Number.isSafeInteger(player) || player !== players.length + 1)
      throw new Error("Invalid player");
    players.push(
      recordedCalls(await readFile(join(directory, `player-${player}.jsonl`), "utf8"), tools),
    );
  }
  return players;
}

/** @param {string} directory @param {any} report */
export async function sharedCalls(directory, report) {
  const players = await playerCalls(directory, report);
  return report.callOrder.map((/** @type {[number,number]} */ [player, index]) => ({
    ...players[player - 1][index],
    player,
  }));
}
