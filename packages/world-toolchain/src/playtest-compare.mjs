import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { playerCalls } from "./group-playtest.mjs";
import { standing } from "./living-score.mjs";
import { header, row, runCosts, validId } from "./playtest-cost.mjs";

/** @typedef {{name?: string, input?: unknown, answer?: any, error?: boolean}} Call */
/** @typedef {{runId: string, setId?: string, app?: string, pack?: {id?: string}, calls?: Call[], won?: boolean, actions?: number, score?: unknown, maximumScore?: unknown}} Run */
/** @typedef {{index: number, call: Call, key: string, code: string, place: string | null}} Refusal */
/**
 * @typedef {{
 *   runId: string, won: boolean, actions: number | null, score: number | null, maximum: number | null,
 *   acts: number, refusedShare: number | null, refused: Map<string, number>, repeats: number,
 *   refusals: Refusal[], last: {index: number, call: Call}
 * }} Played
 */
/**
 * @typedef {{
 *   name: string, higher: boolean, value: (run: Played) => number | null,
 *   pair?: (run: Played) => [number, number]
 * }} Measure
 */

/** @param {string} source */
async function load(source) {
  const isDirectory = await stat(source).then(
    (found) => found.isDirectory(),
    () => false,
  );
  if (!isDirectory && (!validId(source) || source === "." || source === ".."))
    throw new Error("Invalid set");
  /** @type {Map<string, Run>} */
  const runs = new Map();
  /** @param {Run} run */
  function add(run) {
    if (!validId(run.runId) || runs.has(run.runId) || (run.setId != null && !validId(run.setId)))
      throw new Error("Invalid playtest record");
    runs.set(run.runId, run);
  }
  const group = isDirectory ? source : join("playtests", source);
  const reportPath = join(group, "report.json");
  const report = (await stat(reportPath).catch(() => null))?.isFile()
    ? JSON.parse(await readFile(reportPath, "utf8"))
    : null;
  if (Array.isArray(report?.players)) {
    if (!validId(report.setId) || (!isDirectory && report.setId !== source))
      throw new Error("Invalid group set");
    const calls = await playerCalls(group, report);
    for (const [index, player] of report.players.entries()) {
      add({
        ...player,
        setId: report.setId,
        pack: report.pack,
        app: report.app,
        calls: calls[index],
        costs: {
          agent: {
            knownCostMicrousd: player.costMicrousd,
            unknownCalls: player.costMicrousd == null ? 1 : 0,
            inputTokens: player.tokens?.input,
            outputTokens: player.tokens?.output,
          },
          // Judges bill the set once.
          judges: index === 0 ? report.judges : [],
        },
      });
    }
  } else {
    const directory = isDirectory ? source : "playtests";
    for (const file of await readdir(directory, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".json")) continue;
      const run = JSON.parse(await readFile(join(directory, file.name), "utf8"));
      if (isDirectory || run.setId === source) add(run);
    }
  }
  if (!runs.size) throw new Error("Empty set");
  return [...runs.values()].sort((a, b) => (a.runId < b.runId ? -1 : 1));
}

/** @param {any} value */
const finite = (value) => (Number.isFinite(value) ? /** @type {number} */ (value) : null);

/** @param {any} answer */
function refusal(answer) {
  if (answer?.outcome?.status === "refused") return answer.outcome.code ?? "refused";
  if (answer?.refusal) return String(answer.refusal.code);
  if (answer?.ok === false && typeof answer.code === "string") return answer.code;
  if (answer && typeof answer === "object" && (answer.ok === false || answer.error))
    return typeof answer.error === "string" ? answer.error : "error";
  return null;
}

/** JSON with object keys sorted, so equal values written in another field order match.
 * @param {unknown} value @returns {string} */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .filter((key) => /** @type {any} */ (value)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonical(/** @type {any} */ (value)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

/** @param {any} answer */
function withoutTurn(answer) {
  if (!answer || typeof answer !== "object") return canonical(answer);
  const { turn: _turn, ...rest } = answer;
  return canonical(rest);
}

/** @param {any} call */
const answerOf = (call) => call?.answer?.answer ?? call?.answer;

/** A run played when a call's answer shows a started game; a failed or empty start did not.
 * @param {Run} run */
const hasPlayed = (run) =>
  run.won === true ||
  (run.calls ?? []).some((call) => call.answer?.gameScore != null) ||
  (run.calls ?? []).some((call) =>
    [call?.answer, answerOf(call)].some(
      (answer) => typeof answer?.gameId === "string" || typeof answer?.world?.worldId === "string",
    ),
  );

/** The action an act call tried, without its game and token. @param {Call} call */
function actionKey(call) {
  const { gameId: _gameId, token: _token, ...rest } = /** @type {any} */ (call.input ?? {});
  return `${call.name} ${canonical(rest)}`;
}

/** @param {Run} run @returns {Played} */
function played(run) {
  const calls = run.calls ?? [];
  const answers = calls.map(answerOf);
  const living = standing(calls);
  const scores = [living.score, ...answers.map((answer) => finite(answer?.score))].filter(
    (score) => score !== null,
  );
  const maxima = [
    living.maximumScore,
    run.maximumScore,
    ...answers.map((answer) => answer?.maximumScore),
  ]
    .map(finite)
    .filter((maximum) => maximum !== null);
  /** @type {Map<string, number>} */
  const refused = new Map();
  /** @type {Refusal[]} */
  const refusals = [];
  let acts = 0;
  /** @type {number | null} */
  let actsToWin = null;
  let repeats = 0;
  /** @type {string | null} */
  let place = null;
  calls.forEach((call, index) => {
    const before = place;
    const name = answers[index]?.look?.place?.name ?? answers[index]?.look?.name;
    if (typeof name === "string") place = name;
    const key = `${call.name} ${canonical(call.input)}`;
    const answer = withoutTurn(answers[index]);
    if (
      calls
        .slice(0, index)
        .some(
          (earlier, before) =>
            `${earlier.name} ${canonical(earlier.input)}` === key &&
            withoutTurn(answers[before]) === answer,
        )
    )
      repeats++;
    const ended = answers[index]?.ended;
    if (
      actsToWin === null &&
      call.name === "play_games" &&
      !call.error &&
      refusal(answers[index]) === null &&
      Array.isArray(ended) &&
      ended.some(
        (/** @type {any} */ game) =>
          Array.isArray(game?.players) &&
          game.players.some((/** @type {any} */ player) => player?.you && player.result === "win"),
      )
    )
      actsToWin = acts;
    if (call.name !== "act" && call.name !== "play_act") return;
    acts++;
    if (
      actsToWin === null &&
      (answers[index]?.outcome === "won" || answers[index]?.gameScore?.result === "win")
    )
      actsToWin = acts;
    const code = refusal(answers[index]);
    if (code === null) return;
    refused.set(code, (refused.get(code) ?? 0) + 1);
    refusals.push({ index, call, key: actionKey(call), code, place: before });
  });
  const won = run.won === true;
  return {
    runId: run.runId,
    won,
    actions: won ? (actsToWin ?? finite(run.actions)) : null,
    score: scores.length ? Math.max(...scores) : finite(run.score),
    maximum: maxima.length ? Math.max(...maxima) : null,
    acts,
    refusedShare: acts ? refusals.length / acts : null,
    refused,
    repeats,
    refusals,
    last: { index: calls.length - 1, call: calls[calls.length - 1] },
  };
}

/** @param {number[]} values */
function spread(values) {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1);
  return { mean, variance };
}

/**
 * A pooled share across runs, part over whole, and the variance of that estimate from how far
 * each run's part strays from the share its whole would give (the ratio estimator's variance),
 * so the judged change is the displayed one and its noise still comes from the repeats.
 * @param {[number, number][]} runs
 */
function pooledSpread(runs) {
  const used = runs.filter(([, whole]) => whole > 0);
  const k = used.length;
  const total = used.reduce((sum, [, whole]) => sum + whole, 0);
  const mean = used.reduce((sum, [part]) => sum + part, 0) / total;
  const average = total / k;
  const residuals = used.reduce((sum, [part, whole]) => sum + (part - mean * whole) ** 2, 0);
  return { n: k, mean, error: residuals / (k - 1) / k / average ** 2 };
}

/** @param {number[]} values */
function meanSpread(values) {
  const { mean, variance } = spread(values);
  return { n: values.length, mean, error: variance / values.length };
}

/**
 * @param {Measure} measure @param {number[]} before @param {number[]} after
 * @param {[[number, number][], [number, number][]]} [pairs] each side's per-run part and whole
 */
function judge(measure, before, after, pairs) {
  const [b, a] = pairs ? pairs.map(pooledSpread) : [before, after].map(meanSpread);
  if (b.n < 3 || a.n < 3) return "too few repeats";
  const noise = 2 * Math.sqrt(b.error + a.error);
  if (Math.abs(a.mean - b.mean) <= noise) return "within noise";
  return a.mean > b.mean === measure.higher ? "improved" : "worse";
}

/** @param {Measure} measure @param {Played[]} runs @param {number[]} values */
function show(measure, runs, values) {
  if (measure.pair) {
    const pairs = runs.map(measure.pair);
    const part = pairs.reduce((sum, [p]) => sum + p, 0);
    const whole = pairs.reduce((sum, [, w]) => sum + w, 0);
    return whole ? `${(part / whole).toFixed(2)} (${part}/${whole})` : "-";
  }
  if (!values.length) return "-";
  const mean = (values.reduce((a, b) => a + b, 0) / values.length).toFixed(2);
  if (measure.name === "win rate")
    return `${mean} (${values.filter(Boolean).length}/${values.length})`;
  return `${mean} (n=${values.length})`;
}

/**
 * Runs reaching at least each whole score from 0 to top. The count only changes just above a
 * score some run reached, so equal consecutive counts print as one range and the line stays as
 * long as the recorded progress, whatever the maximum.
 * @param {Played[]} runs @param {number} top
 */
function dropOff(runs, top) {
  const reached = runs.map((run) => run.score ?? -1);
  const starts = [
    ...new Set([0, ...reached.filter((score) => score >= 0).map((score) => Math.floor(score) + 1)]),
  ]
    .filter((start) => start <= top)
    .sort((a, b) => a - b);
  return starts
    .map((start, index) => {
      const end = index + 1 < starts.length ? starts[index + 1] - 1 : top;
      const count = reached.filter((score) => score >= start).length;
      return `${start === end ? start : `${start}-${end}`}: ${count}`;
    })
    .join(", ");
}

/** @param {Run[]} runs */
const neverPlayed = (runs) =>
  runs
    .filter((run) => !hasPlayed(run))
    .map((run) => run.runId)
    .join(", ") || "none";

/**
 * Names the first after-run that did not win (else the lowest scoring) and its first refused
 * attempt that no before-run of the case had: the place the player was in (from the last
 * answer before the call), the action without game and token, and the refusal code. A refusal
 * with no readable place, or one a placeless before-refusal shares, matches on action and code.
 * When every refusal was refused before too, it says so and names the run's last call instead.
 * @param {Played[]} after @param {Played[]} before
 */
function wentWrong(after, before) {
  const run =
    after.find((candidate) => !candidate.won) ??
    after.reduce((low, candidate) =>
      (candidate.score ?? -Infinity) < (low.score ?? -Infinity) ? candidate : low,
    );
  /** @param {Refusal} r */
  const attempt = (r) => `${r.key} ${r.code}`;
  const earlier = before.flatMap((played) => played.refusals);
  const placed = new Set(earlier.map((r) => `${r.place} ${attempt(r)}`));
  const anywhere = new Set(earlier.filter((r) => r.place === null).map(attempt));
  const any = new Set(earlier.map(attempt));
  const refusal = run.refusals.find((r) =>
    r.place === null
      ? !any.has(attempt(r))
      : !anywhere.has(attempt(r)) && !placed.has(`${r.place} ${attempt(r)}`),
  );
  /** @param {{index: number, call: Call}} at */
  const named = ({ index, call }) =>
    `call ${index + 1} ${call?.name} ${JSON.stringify(call?.input)}`;
  if (refusal) return `went wrong: run ${run.runId} ${named(refusal)} refused ${refusal.code}`;
  return `went wrong: run ${run.runId}: no new refusal explains the change; last ${named(run.last)}`;
}

/**
 * The overall judgement of a measure, from the matched case judgements: a change in how many
 * runs each case has cannot pass for a change in any case.
 * @param {string[]} judgements
 */
function overall(judgements) {
  const worse = judgements.filter((j) => j === "worse").length;
  const improved = judgements.filter((j) => j === "improved").length;
  if (worse && improved) return `mixed (worse in ${worse}, improved in ${improved} cases)`;
  if (worse) return "worse";
  if (improved) return "improved";
  return judgements.includes("within noise") ? "within noise" : "too few repeats";
}

/**
 * @param {string} key @param {Run[]} before @param {Run[]} after @param {string[]} codes
 * @param {string[][]} [cases] each measure's judgement in every case, for the overall block
 */
function block(key, before, after, codes, cases) {
  const sides = [before, after].map((runs) => runs.filter(hasPlayed).map(played));
  /** @type {Measure[]} */
  const measures = [
    { name: "win rate", higher: true, value: (run) => (run.won ? 1 : 0) },
    {
      name: "action calls to a win",
      higher: false,
      value: (run) => run.actions,
    },
    { name: "score reached", higher: true, value: (run) => run.score },
    {
      name: "refused share",
      higher: false,
      value: (run) => run.refusedShare,
      pair: (run) => [run.refusals.length, run.acts],
    },
    ...codes.map((code) => ({
      name: `refused ${code}`,
      higher: false,
      /** @param {Played} run */
      value: (run) => run.refused.get(code) ?? 0,
    })),
    {
      name: "repeated calls that changed nothing",
      higher: false,
      value: (run) => run.repeats,
    },
  ];
  let worse = false;
  /** @type {string[]} */
  const judgements = [];
  const rows = measures.map((measure, index) => {
    const [b, a] = sides.map(
      (runs) => /** @type {number[]} */ (runs.map(measure.value).filter((v) => v !== null)),
    );
    const judgement = cases
      ? overall(cases.map((judged) => judged[index]))
      : judge(
          measure,
          b,
          a,
          measure.pair &&
            /** @type {[[number, number][], [number, number][]]} */ (
              sides.map((runs) => runs.map(/** @type {any} */ (measure.pair)))
            ),
        );
    judgements.push(judgement);
    worse ||= judgement === "worse";
    return [measure.name, show(measure, sides[0], b), show(measure, sides[1], a), judgement].join(
      "\t",
    );
  });
  const top = Math.max(0, ...sides.flat().flatMap((run) => [run.score ?? 0, run.maximum ?? 0]));
  const text = [
    `Case ${key}: before ${before.length} runs, after ${after.length} runs`,
    "Measure\tBefore\tAfter\tJudgement",
    ...rows,
    `never played before: ${neverPlayed(before)}`,
    `never played after: ${neverPlayed(after)}`,
    `scores reached before: ${dropOff(sides[0], top)}`,
    `scores reached after: ${dropOff(sides[1], top)}`,
    ...(worse && !cases && sides[1].length ? [wentWrong(sides[1], sides[0])] : []),
  ].join("\n");
  return { text, judgements };
}

/** @param {Run} run */
const caseKey = (run) => `${run.pack?.id ?? "unknown"} ${run.app ?? "unknown"}`;

/** @param {string[]} args */
export async function playtestCompare(args) {
  let positionals;
  try {
    ({ positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {},
    }));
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
    if (hasPlayed(run)) for (const code of played(run).refused.keys()) codes.add(code);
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
  blocks.push(
    block(
      "overall",
      before,
      after,
      sorted,
      blocks.map((judged) => judged.judgements),
    ),
  );
  const costs = [
    header,
    ...sets.map((runs, index) =>
      row(
        `${index ? "after" : "before"} ${positionals[index]}`,
        runs.map((run) => runCosts(run).costs),
      ),
    ),
  ];
  console.log([...blocks.map((judged) => judged.text), costs.join("\n")].join("\n\n"));
  return 0;
}
