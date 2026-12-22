import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

/** @param {unknown} value */
function quantity(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d+$/u.test(value)) return BigInt(value);
  return null;
}

/** @typedef {{knownCostMicrousd?: unknown, unknownCalls?: unknown, inputTokens?: unknown, outputTokens?: unknown} | null | undefined} Part */
/** @typedef {{agent: Part, worlds: Part[], judges: Part[]}} Costs */

/** @param {bigint} value @param {boolean} incomplete @param {boolean} dollars */
function display(value, incomplete, dollars) {
  if (incomplete && value === 0n) return "unknown";
  const amount = dollars
    ? `$${value / 1_000_000n}.${String(value % 1_000_000n).padStart(6, "0")}`
    : String(value);
  return incomplete ? `at least ${amount}` : amount;
}

/** @param {Part[]} parts */
function sum(parts) {
  let cost = 0n;
  let tokens = 0n;
  let missingCost = false;
  let missingTokens = false;
  for (const part of parts) {
    const price = quantity(part?.knownCostMicrousd);
    const input = quantity(part?.inputTokens);
    const output = quantity(part?.outputTokens);
    missingCost ||= price === null || quantity(part?.unknownCalls) !== 0n;
    missingTokens ||= input === null || output === null;
    cost += price ?? 0n;
    tokens += (input ?? 0n) + (output ?? 0n);
  }
  return [display(cost, missingCost, true), display(tokens, missingTokens, false)];
}

export const header = "Scope\tAgent\tTokens\tWorld\tTokens\tJudges\tTokens\tTotal\tTokens";

/** @param {string} scope @param {Costs[]} runs */
export function row(scope, runs) {
  const agents = runs.map((run) => run.agent);
  const worlds = runs.flatMap((run) => run.worlds);
  const judges = runs.flatMap((run) => run.judges);
  return [
    scope,
    ...sum(agents),
    ...sum(worlds),
    ...sum(judges),
    ...sum([...agents, ...worlds, ...judges]),
  ].join("\t");
}

/**
 * @param {{games?: {gameId: string, world: Part}[], gameId?: string, calls?: {name: string, answer?: {gameId?: string}}[]}} run
 * @param {Part} firstWorld
 */
function gameTotals(run, firstWorld) {
  /** @type {Map<string, Part>} */
  const totals = new Map();
  if (run.games) {
    for (const { gameId, world } of run.games) totals.set(gameId, world);
  } else {
    if (run.gameId != null) totals.set(run.gameId, firstWorld);
    for (const call of run.calls ?? []) {
      const id = call.answer?.gameId;
      if (call.name === "start_game" && id && !totals.has(id))
        totals.set(id, totals.size ? null : firstWorld);
    }
  }
  return totals;
}

/**
 * Reads one record's costs and the world total of each game it started.
 * @param {any} run
 * @returns {{costs: Costs, totals: Map<string, Part>}}
 */
export function runCosts(run) {
  const { agent, world, judges } = run.costs ?? {};
  const totals = gameTotals(run, world);
  const costs = {
    agent,
    worlds: totals.size ? [...totals.values()] : [world],
    judges: Array.isArray(judges) ? judges : [null],
  };
  return { costs, totals };
}

/** @param {string} directory @param {string | undefined} set */
async function table(directory, set) {
  /** @type {Map<string, Costs>} */
  const runs = new Map();
  /** @type {Map<string, Costs[]>} */
  const games = new Map();
  const sets = new Set();
  for (const file of await readdir(directory, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    const run = JSON.parse(await readFile(join(directory, file.name), "utf8"));
    if (set !== undefined && run.setId !== set) continue;
    if (!validId(run.runId) || runs.has(run.runId) || (run.setId != null && !validId(run.setId)))
      throw new Error("Invalid playtest record");
    sets.add(run.setId);
    const { costs, totals } = runCosts(run);
    runs.set(run.runId, costs);
    for (const [gameId, total] of totals) {
      if (!validId(gameId)) throw new Error("Invalid playtest record");
      const group = games.get(gameId) ?? [];
      group.push({
        agent: totals.size === 1 ? costs.agent : null,
        worlds: [total],
        judges: totals.size === 1 || !costs.judges.length ? costs.judges : [null],
      });
      games.set(gameId, group);
    }
  }
  if (!runs.size) throw new Error("Empty set");
  const id = sets.size === 1 && sets.values().next().value;
  return [
    header,
    row(id ? `set ${id}` : "set", [...runs.values()]),
    ...[...runs.keys()]
      .sort()
      .map((key) => row(`run ${key}`, [/** @type {Costs} */ (runs.get(key))])),
    ...[...games.keys()].sort().map((key) => row(`game ${key}`, games.get(key) ?? [])),
  ].join("\n");
}

/** @param {unknown} id */
export function validId(id) {
  return typeof id === "string" && /^[\w.-]+$/u.test(id);
}

/** @param {string[]} args */
export async function playtestCost(args) {
  let options;
  try {
    options = parseArgs({ args, allowPositionals: true, options: { set: { type: "string" } } });
    if (options.positionals.length > 1) throw new Error("Unexpected argument");
  } catch {
    console.error("Usage: clockgrove world playtest cost [directory] [--set ID]");
    return 2;
  }
  try {
    console.log(await table(options.positionals[0] ?? "playtests", options.values.set));
    return 0;
  } catch {
    console.error("Could not read a nonempty set of playtest records.");
    return 1;
  }
}
