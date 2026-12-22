import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { header, row, runCosts, validId } from "./playtest-cost.mjs";

/** @typedef {{name?: string, input?: unknown, answer?: any}} Call */
/** @typedef {{runId: string, setId?: string, app?: string, pack?: {id?: string}, calls?: Call[], won?: boolean, actions?: number, score?: unknown, maximumScore?: unknown}} Run */
/**
 * @typedef {{
 *   runId: string, won: boolean, actions: number | null, score: number | null, maximum: number | null,
 *   refusedShare: number | null, refused: Map<string, number>, repeats: number,
 *   wrong: {index: number, call: Call, code: string | null}
 * }} Played
 */
/** @typedef {{name: string, higher: boolean, value: (run: Played) => number | null}} Measure */

/** @param {string} source */
async function load(source) {
  const isDirectory = await stat(source).then(
    (found) => found.isDirectory(),
    () => false,
  );
  if (!isDirectory && !validId(source)) throw new Error("Invalid set");
  const directory = isDirectory ? source : "playtests";
  /** @type {Map<string, Run>} */
  const runs = new Map();
  for (const file of await readdir(directory, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    const run = JSON.parse(await readFile(join(directory, file.name), "utf8"));
    if (!isDirectory && run.setId !== source) continue;
    if (!validId(run.runId) || runs.has(run.runId) || (run.setId != null && !validId(run.setId)))
      throw new Error("Invalid playtest record");
    runs.set(run.runId, run);
  }
  if (!runs.size) throw new Error("Empty set");
  return [...runs.values()].sort((a, b) => (a.runId < b.runId ? -1 : 1));
}

/** @param {any} value */
const finite = (value) => (Number.isFinite(value) ? /** @type {number} */ (value) : null);

/** @param {any} answer */
function refusal(answer) {
  if (answer?.refusal) return String(answer.refusal.code);
  if (answer && typeof answer === "object" && (answer.ok === false || answer.error))
    return typeof answer.error === "string" ? answer.error : "error";
  return null;
}

/** @param {any} answer */
function withoutTurn(answer) {
  if (!answer || typeof answer !== "object") return JSON.stringify(answer);
  const { turn: _turn, ...rest } = answer;
  return JSON.stringify(rest);
}

/** @param {Run} run @returns {Played} */
function played(run) {
  const calls = run.calls ?? [];
  const answers = calls.map((call) => call?.answer?.answer ?? call?.answer);
  const scores = answers.map((answer) => finite(answer?.score)).filter((score) => score !== null);
  const maxima = [run.maximumScore, ...answers.map((answer) => answer?.maximumScore)]
    .map(finite)
    .filter((maximum) => maximum !== null);
  /** @type {Map<string, number>} */
  const refused = new Map();
  let acts = 0;
  let firstRefused = -1;
  let repeats = 0;
  calls.forEach((call, index) => {
    const key = `${call.name} ${JSON.stringify(call.input)}`;
    const answer = withoutTurn(answers[index]);
    if (
      calls
        .slice(0, index)
        .some(
          (earlier, before) =>
            `${earlier.name} ${JSON.stringify(earlier.input)}` === key &&
            withoutTurn(answers[before]) === answer,
        )
    )
      repeats++;
    if (call.name !== "act") return;
    acts++;
    const code = refusal(answers[index]);
    if (code === null) return;
    refused.set(code, (refused.get(code) ?? 0) + 1);
    if (firstRefused < 0) firstRefused = index;
  });
  const wrongIndex = firstRefused < 0 ? calls.length - 1 : firstRefused;
  return {
    runId: run.runId,
    won: run.won === true,
    actions: run.won === true ? finite(run.actions) : null,
    score: scores.length ? Math.max(...scores) : finite(run.score),
    maximum: maxima.length ? Math.max(...maxima) : null,
    refusedShare: acts ? [...refused.values()].reduce((a, b) => a + b, 0) / acts : null,
    refused,
    repeats,
    wrong: {
      index: wrongIndex,
      call: calls[wrongIndex],
      code: firstRefused < 0 ? null : refusal(answers[firstRefused]),
    },
  };
}

/** @param {number[]} values */
function spread(values) {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1);
  return { mean, variance };
}

/** @param {Measure} measure @param {number[]} before @param {number[]} after */
function judge(measure, before, after) {
  if (before.length < 3 || after.length < 3) return "too few repeats";
  const b = spread(before);
  const a = spread(after);
  const noise = 2 * Math.sqrt(b.variance / before.length + a.variance / after.length);
  if (Math.abs(a.mean - b.mean) <= noise) return "within noise";
  return a.mean > b.mean === measure.higher ? "improved" : "worse";
}

/** @param {Measure} measure @param {number[]} values */
function show(measure, values) {
  if (!values.length) return "-";
  const mean = (values.reduce((a, b) => a + b, 0) / values.length).toFixed(2);
  if (measure.name === "win rate")
    return `${mean} (${values.filter(Boolean).length}/${values.length})`;
  return `${mean} (n=${values.length})`;
}

/** @param {Played[]} runs @param {number} top */
function dropOff(runs, top) {
  const counts = [];
  for (let score = 0; score <= top; score++)
    counts.push(`${score}: ${runs.filter((run) => (run.score ?? -1) >= score).length}`);
  return counts.join(", ");
}

/** @param {Run[]} runs */
const neverPlayed = (runs) =>
  runs
    .filter((run) => !run.calls?.length)
    .map((run) => run.runId)
    .join(", ") || "none";

/** @param {Played[]} runs */
function wentWrong(runs) {
  const run =
    runs.find((candidate) => !candidate.won) ??
    runs.reduce((low, candidate) =>
      (candidate.score ?? -Infinity) < (low.score ?? -Infinity) ? candidate : low,
    );
  const { index, call, code } = run.wrong;
  const refused = code === null ? "" : ` refused ${code}`;
  return `went wrong: run ${run.runId} call ${index + 1} ${call.name} ${JSON.stringify(call.input)}${refused}`;
}

/** @param {string} key @param {Run[]} before @param {Run[]} after @param {string[]} codes */
function block(key, before, after, codes) {
  const sides = [before, after].map((runs) => runs.filter((run) => run.calls?.length).map(played));
  /** @type {Measure[]} */
  const measures = [
    { name: "win rate", higher: true, value: (run) => (run.won ? 1 : 0) },
    { name: "action calls to a win", higher: false, value: (run) => run.actions },
    { name: "score reached", higher: true, value: (run) => run.score },
    { name: "refused share", higher: false, value: (run) => run.refusedShare },
    ...codes.map((code) => ({
      name: `refused ${code}`,
      higher: false,
      /** @param {Played} run */
      value: (run) => run.refused.get(code) ?? 0,
    })),
    { name: "repeated calls that changed nothing", higher: false, value: (run) => run.repeats },
  ];
  let worse = false;
  const rows = measures.map((measure) => {
    const [b, a] = sides.map(
      (runs) => /** @type {number[]} */ (runs.map(measure.value).filter((v) => v !== null)),
    );
    const judgement = judge(measure, b, a);
    worse ||= judgement === "worse";
    return [measure.name, show(measure, b), show(measure, a), judgement].join("\t");
  });
  const top = Math.max(0, ...sides.flat().flatMap((run) => [run.score ?? 0, run.maximum ?? 0]));
  return [
    `Case ${key}: before ${before.length} runs, after ${after.length} runs`,
    "Measure\tBefore\tAfter\tJudgement",
    ...rows,
    `never played before: ${neverPlayed(before)}`,
    `never played after: ${neverPlayed(after)}`,
    `scores reached before: ${dropOff(sides[0], top)}`,
    `scores reached after: ${dropOff(sides[1], top)}`,
    ...(worse && key !== "overall" && sides[1].length ? [wentWrong(sides[1])] : []),
  ].join("\n");
}

/** @param {Run} run */
const caseKey = (run) => `${run.pack?.id ?? "unknown"} ${run.app ?? "unknown"}`;

/** @param {string[]} args */
export async function playtestCompare(args) {
  let positionals;
  try {
    ({ positionals } = parseArgs({ args, allowPositionals: true, options: {} }));
    if (positionals.length !== 2) throw new Error("Expected two sets");
  } catch {
    console.error("Usage: clockgrove world playtest compare <before> <after>");
    return 2;
  }
  let sets;
  try {
    sets = await Promise.all(positionals.map(load));
  } catch {
    console.error("Could not read a nonempty set of playtest records.");
    return 1;
  }
  const [before, after] = sets;
  const codes = new Set();
  for (const run of [...before, ...after])
    if (run.calls?.length) for (const code of played(run).refused.keys()) codes.add(code);
  const sorted = [...codes].sort();
  const keys = [...new Set([...before, ...after].map(caseKey))].sort();
  const blocks = keys.map((key) =>
    block(
      key,
      before.filter((run) => caseKey(run) === key),
      after.filter((run) => caseKey(run) === key),
      sorted,
    ),
  );
  blocks.push(block("overall", before, after, sorted));
  const costs = [
    header,
    ...sets.map((runs, index) =>
      row(
        `${index ? "after" : "before"} ${positionals[index]}`,
        runs.map((run) => runCosts(run).costs),
      ),
    ),
  ];
  console.log([...blocks, costs.join("\n")].join("\n\n"));
  return 0;
}
