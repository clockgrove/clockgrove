import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  accepted,
  answerSchema,
  checkAnswer,
  DIMENSIONS,
  flawCaught,
  kappa,
  RUBRIC,
  RUBRIC_VERSION,
  renderTranscript,
  wholeScores,
} from "./judge-rubric.mjs";
import seeds from "./judge-seeds.json" with { type: "json" };
import { validId } from "./playtest-cost.mjs";

/** @typedef {import("./judge-rubric.mjs").Dimension} Dimension */
/** @typedef {import("./judge-rubric.mjs").Score} Score */
/** @typedef {{calls: number, knownCostMicrousd: number, unknownCalls: number, inputTokens: number|null, outputTokens: number|null}} Total */
/** @typedef {(id: string, transcript: string, items: readonly Dimension[]) => Promise<Record<string, Score>>} Assess */

const usage = `Usage: clockgrove world playtest judge --seeded --judge <provider/model> [--judge <provider/model> ...]
       clockgrove world playtest judge <set> --judge <provider/model> --judge <provider/model> --tie-break <provider/model>`;
const modelId = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9.-]*$/u;
// The family whose models play for each app, which may not judge its own players.
/** @type {Record<string, string>} */
const playerFamilies = { "claude-code": "anthropic" };

/** @param {string} id */
const reportPath = (id) => `${join("playtests", "judges", ...id.split("/"))}.json`;

/** @returns {Total} */
const emptyTotal = () => ({
  calls: 0,
  knownCostMicrousd: 0,
  unknownCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
});

/** @param {number|null} sum @param {unknown} value */
const addTokens = (sum, value) =>
  sum !== null && Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0
    ? sum + /** @type {number} */ (value)
    : null;

/** @param {Total} total */
function costLine(total) {
  const dollars = `$${(total.knownCostMicrousd / 1_000_000).toFixed(6)}`;
  const cost = !total.unknownCalls
    ? dollars
    : total.knownCostMicrousd
      ? `at least ${dollars}`
      : "unknown";
  /** @param {number|null} n */
  const tokens = (n) => (n === null ? "unknown" : String(n));
  return `${cost}, ${total.calls} call${total.calls === 1 ? "" : "s"}, ${tokens(total.inputTokens)} input + ${tokens(total.outputTokens)} output tokens`;
}

/**
 * Scores through the AI gateway, adding each call's tokens and reported cost to its judge's total.
 * @param {string} apiKey @param {Map<string, Total>} totals
 * @returns {Promise<Assess>}
 */
async function gatewayJudge(apiKey, totals) {
  const { createGateway, generateText, Output, jsonSchema } = await import("ai");
  const gateway = createGateway({ apiKey });
  return async (id, transcript, items) => {
    const result = await generateText({
      model: gateway(id),
      system: `${RUBRIC}\nReturn exactly these items: ${items.join(", ")}.`,
      prompt: transcript,
      output: Output.object({ schema: jsonSchema(/** @type {any} */ (answerSchema(items))) }),
      maxRetries: 0,
      // As in scripts/ci/judge-rubric-pilot.mjs (#1411): each assessment gets 30 seconds.
      abortSignal: AbortSignal.timeout(30_000),
    });
    const total = totals.get(id) ?? emptyTotal();
    totals.set(id, total);
    total.calls++;
    total.inputTokens = addTokens(total.inputTokens, result.usage?.inputTokens);
    total.outputTokens = addTokens(total.outputTokens, result.usage?.outputTokens);
    const reported = /** @type {any} */ (result.providerMetadata)?.gateway?.cost;
    const usd =
      typeof reported === "string" || typeof reported === "number" ? Number(reported) : NaN;
    if (Number.isFinite(usd) && usd >= 0) total.knownCostMicrousd += Math.round(usd * 1_000_000);
    else total.unknownCalls++;
    return checkAnswer(result.output, items, transcript);
  };
}

/**
 * Whether the paired save is under way, and whether an interruption arrived during it: an
 * interruption then waits until the save completes or rolls back, so it never leaves one file
 * replaced and its pair not.
 */
const interruption = { saving: false, pending: false };

/**
 * Replaces each file with its new text, all or none: each is staged beside its file first, and
 * when any staging or replacement fails, every file already replaced gets its previous text back.
 * @param {[string, string][]} files @returns {Promise<boolean>} whether all were replaced
 */
async function replaceTogether(files) {
  const staged = files.map(([path, text]) => ({
    path,
    text,
    temporary: `${path}.${randomUUID()}`,
  }));
  /** @type {{path: string, previous: string|null}[]} */
  const replaced = [];
  interruption.saving = true;
  try {
    for (const { temporary, text } of staged)
      await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
    for (const { path, temporary } of staged) {
      const previous = await readFile(path, "utf8").catch((error) => {
        if (error?.code === "ENOENT") return null;
        throw error;
      });
      await rename(temporary, path);
      replaced.push({ path, previous });
    }
    return true;
  } catch {
    for (const { path, previous } of replaced.reverse())
      await (previous === null
        ? rm(path, { force: true })
        : writeFile(path, previous, { mode: 0o600 })
      ).catch(() => {});
    return false;
  } finally {
    for (const { temporary } of staged) await rm(temporary, { force: true }).catch(() => {});
    interruption.saving = false;
  }
}

/**
 * Runs judge while this process alone holds the set's `.judgement.lock`, created exclusively
 * before any gateway request and removed when judge ends or the command is interrupted, so two
 * judge commands on one set never run at once. When the lock already exists, judge never runs.
 * An interruption during the paired save waits for it to complete or roll back, then exits 130.
 * @param {string} directory @param {() => Promise<number>} judge @returns {Promise<number>}
 */
async function locked(directory, judge) {
  const lock = join(directory, ".judgement.lock");
  try {
    await writeFile(lock, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (/** @type {any} */ (error)?.code !== "EEXIST") {
      console.error("Could not save the judgement.");
      return 1;
    }
    console.error(
      `Refused: ${lock} exists, so another judge command may be running on this set. Delete it if no other judge command is running on that set.`,
    );
    return 2;
  }
  const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
  const interrupted = () => {
    if (interruption.saving) {
      interruption.pending = true;
      return;
    }
    rmSync(lock, { force: true });
    console.error("Interrupted; the judgement was not saved.");
    process.exit(130);
  };
  for (const signal of signals) process.on(signal, interrupted);
  let code = 1;
  try {
    code = await judge();
  } finally {
    for (const signal of signals) process.off(signal, interrupted);
    await rm(lock, { force: true }).catch(() => {});
  }
  if (!interruption.pending) return code;
  interruption.pending = false;
  console.error(
    code === 0
      ? "Interrupted after the judgement was saved."
      : "Interrupted; the judgement was not saved.",
  );
  return 130;
}

/** @param {string} path */
async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

/** @param {Assess} assess @param {string[]} judges @param {Map<string, Total>} totals */
async function seeded(assess, judges, totals) {
  const lines = [];
  for (const judge of judges) {
    const scored = [];
    for (const seed of seeds) {
      let scores;
      try {
        scores = await assess(judge, seed.transcript, DIMENSIONS);
      } catch (error) {
        console.error(`Judge ${judge} failed on the ${seed.flaw} seed: ${error?.message ?? error}`);
        return 1;
      }
      const caught = flawCaught(scores[seed.flaw]);
      scored.push({ flaw: seed.flaw, name: seed.name, scores, caught });
    }
    const caught = scored.filter((seed) => seed.caught).map((seed) => seed.flaw);
    const missed = scored.filter((seed) => !seed.caught).map((seed) => seed.flaw);
    const cost = totals.get(judge) ?? emptyTotal();
    const path = reportPath(judge);
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(
        path,
        `${JSON.stringify({ rubricVersion: RUBRIC_VERSION, judge, seeds: scored, caught, missed, cost }, null, 2)}\n`,
      );
    } catch {
      console.error(`Could not save ${path}.`);
      return 1;
    }
    lines.push(
      `Judge ${judge}: caught ${caught.length}/${scored.length} (${caught.join(", ") || "none"}), missed ${missed.join(", ") || "none"}`,
      `Cost ${judge}: ${costLine(cost)}`,
    );
  }
  console.log(lines.join("\n"));
  return 0;
}

/** @param {string} source */
async function setDirectory(source) {
  const isDirectory = await stat(source).then(
    (found) => found.isDirectory(),
    () => false,
  );
  if (isDirectory) return source;
  if (!validId(source)) throw new Error("Invalid set");
  return join("playtests", source);
}

/** @param {Score|undefined} entry */
const number = (entry) =>
  entry && accepted(entry) && entry.score !== null ? entry.score : undefined;

/** @param {Score} a @param {Score} b */
function disputed(a, b) {
  if (!accepted(a) || !accepted(b) || (a.score === null) !== (b.score === null)) return true;
  // More than one point apart is a dispute, as in the rubric pilot.
  return a.score !== null && b.score !== null && Math.abs(a.score - b.score) > 1;
}

/** @param {Score} a @param {Score} b @param {Score|undefined} c */
function finalScore(a, b, c) {
  if (!c)
    return a.score === null
      ? null
      : /** @type {number} */ (a.score + /** @type {number} */ (b.score)) / 2;
  const scores = [number(a), number(b), number(c)];
  if (scores.every((score) => score !== undefined))
    return /** @type {number[]} */ (scores).sort((x, y) => x - y)[1];
  return accepted(c) ? c.score : null;
}

/** @param {string} letter @param {Score|undefined} entry */
function shown(letter, entry) {
  if (!entry) return `${letter} unscored`;
  if (!accepted(entry)) return `${letter} rejected (quote not in transcript)`;
  if (entry.score === null) return `${letter} n/a`;
  const quote = /** @type {string} */ (entry.quote).replace(/\s+/gu, " ").trim();
  return `${letter} ${entry.score} ${JSON.stringify(quote.length > 80 ? `${quote.slice(0, 79)}…` : quote)}`;
}

/** @param {string} id @param {{caught: string[], missed: string[]}} report */
function flawLine(id, { caught, missed }) {
  return `Flaws caught by ${id}: ${caught.join(", ") || "none"} (${caught.length}/${caught.length + missed.length}); missed: ${missed.join(", ") || "none"}`;
}

/**
 * The flaws a saved seeded-set report says a judge caught and missed, or null unless it is this
 * judge's report on the current rubric with a whole, consistent result for every seed of the set.
 * @param {any} saved @param {string} id
 */
function calibrated(saved, id) {
  if (saved?.rubricVersion !== RUBRIC_VERSION || saved.judge !== id) return null;
  if (!Array.isArray(saved.seeds) || !Array.isArray(saved.caught) || !Array.isArray(saved.missed))
    return null;
  const flaws = seeds
    .map((seed) => seed.flaw)
    .sort()
    .join();
  const results = saved.seeds.map((/** @type {any} */ seed) => seed?.flaw);
  if ([...results].sort().join() !== flaws) return null;
  // Each result holds the scores calibration wrote and a `caught` that follows from them.
  /** @type {Map<string, string>} */
  const transcripts = new Map(seeds.map((seed) => [seed.flaw, seed.transcript]));
  const whole = saved.seeds.every(
    (/** @type {any} */ seed) =>
      wholeScores(seed.scores, /** @type {string} */ (transcripts.get(seed.flaw))) &&
      typeof seed.caught === "boolean" &&
      seed.caught === flawCaught(seed.scores[seed.flaw]),
  );
  if (!whole) return null;
  const caught = saved.seeds
    .filter((/** @type {any} */ seed) => seed.caught === true)
    .map((/** @type {any} */ seed) => seed.flaw);
  const missed = results.filter((/** @type {string} */ flaw) => !caught.includes(flaw));
  if (saved.caught.join() !== caught.join() || saved.missed.join() !== missed.join()) return null;
  return { caught, missed };
}

/**
 * @param {string} directory @param {string[]} judges @param {string} tieBreak
 * @param {(key: Map<string, Total>) => Promise<Assess>} connect
 */
async function judgeSet(directory, judges, tieBreak, connect) {
  let report;
  try {
    report = await readJson(join(directory, "report.json"));
    if (!Array.isArray(report?.players) || !report.players.length) throw new Error("No players");
  } catch {
    console.error("Could not read a group playtest report.json in that set.");
    return 1;
  }
  const all = [...judges, tieBreak];
  const families = all.map((id) => id.split("/")[0]);
  if (new Set(families).size !== 3) {
    console.error(
      "Refused: the two judges and the tie-break must come from three different providers.",
    );
    return 2;
  }
  const playerFamily = playerFamilies[report.app];
  if (!playerFamily) {
    console.error(
      `Refused: the players' model family of app ${JSON.stringify(report.app)} is unknown.`,
    );
    return 2;
  }
  if (families.includes(playerFamily)) {
    console.error(
      `Refused: ${all.filter((id) => id.startsWith(`${playerFamily}/`)).join(", ")} is from the players' family (${playerFamily}, app ${report.app}).`,
    );
    return 2;
  }
  /** @type {Map<string, {caught: string[], missed: string[]}>} */
  const calibration = new Map();
  const uncalibrated = [];
  for (const id of all) {
    const saved = await readJson(reportPath(id)).catch(() => null);
    const found = calibrated(saved, id);
    if (found) calibration.set(id, found);
    else uncalibrated.push(id);
  }
  if (uncalibrated.length) {
    console.error(
      uncalibrated
        .map(
          (id) =>
            `Refused: ${id} has no seeded-set report for rubric v${RUBRIC_VERSION}. Run clockgrove world playtest judge --seeded --judge ${id} first.`,
        )
        .join("\n"),
    );
    return 2;
  }
  /** @type {{player: number, transcript: string, text: string}[]} */
  const transcripts = [];
  try {
    for (const player of report.players) {
      if (!/^player-\d+\.jsonl$/u.test(player.transcript)) throw new Error("Invalid transcript");
      const events = (await readFile(join(directory, player.transcript), "utf8"))
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line));
      transcripts.push({
        player: player.player,
        transcript: player.transcript,
        text: renderTranscript(player, events, report.players),
      });
    }
  } catch {
    console.error("Could not read the set's player transcripts.");
    return 1;
  }
  return locked(directory, () =>
    judgeLocked(directory, report, judges, tieBreak, calibration, transcripts, connect),
  );
}

/**
 * @param {string} directory @param {any} report @param {string[]} judges @param {string} tieBreak
 * @param {Map<string, {caught: string[], missed: string[]}>} calibration
 * @param {{player: number, transcript: string, text: string}[]} transcripts
 * @param {(key: Map<string, Total>) => Promise<Assess>} connect
 */
async function judgeLocked(directory, report, judges, tieBreak, calibration, transcripts, connect) {
  const all = [...judges, tieBreak];
  /** @type {Map<string, Total>} */
  const totals = new Map(all.map((id) => [id, emptyTotal()]));
  const assess = await connect(totals);
  const [first, second] = judges;
  const lines = [
    `Rubric v${RUBRIC_VERSION}: ${DIMENSIONS.join(", ")}`,
    `Judges: A ${first}, B ${second}, tie-break C ${tieBreak}`,
  ];
  /** @type {number[]} */
  const pairedA = [];
  /** @type {number[]} */
  const pairedB = [];
  const players = [];
  for (const { player, transcript, text } of transcripts) {
    /** @type {string} */
    let current = first;
    try {
      const a = await assess(first, text, DIMENSIONS);
      current = second;
      const b = await assess(second, text, DIMENSIONS);
      const items = DIMENSIONS.filter((item) => disputed(a[item], b[item]));
      current = tieBreak;
      const c = items.length ? await assess(tieBreak, text, items) : {};
      /** @type {Record<string, unknown>} */
      const dimensions = {};
      for (const item of DIMENSIONS) {
        const isDisputed = items.includes(item);
        const final = finalScore(a[item], b[item], isDisputed ? c[item] : undefined);
        dimensions[item] = {
          A: a[item],
          B: b[item],
          C: c[item] ?? null,
          disputed: isDisputed,
          final,
        };
        const left = number(a[item]);
        const right = number(b[item]);
        if (left !== undefined && right !== undefined) {
          pairedA.push(left);
          pairedB.push(right);
        }
        const parts = [shown("A", a[item]), shown("B", b[item])];
        if (isDisputed) parts.push(`disagreement, tie-break ${shown("C", c[item])}`);
        lines.push(
          `Player ${player} ${item}: ${parts.join(" | ")} → ${final === null ? "n/a" : final}`,
        );
      }
      players.push({ player, transcript, dimensions });
    } catch (error) {
      console.error(
        `Judge ${current} failed on player ${player} (${transcript}): ${error?.message ?? error}`,
      );
      return 1;
    }
  }
  const agreement = kappa(pairedA, pairedB);
  lines.push(`Agreement (Cohen's kappa): ${agreement === null ? "n/a" : agreement.toFixed(2)}`);
  for (const id of all)
    lines.push(`Cost ${id}: ${costLine(/** @type {Total} */ (totals.get(id)))}`);
  for (const id of all)
    lines.push(
      flawLine(id, /** @type {{caught: string[], missed: string[]}} */ (calibration.get(id))),
    );
  const judgement = {
    rubricVersion: RUBRIC_VERSION,
    rubric: RUBRIC,
    setId: report.setId ?? null,
    judges,
    tieBreak,
    players,
    kappa: agreement,
    costs: Object.fromEntries(totals),
    flawsCaught: Object.fromEntries(calibration),
  };
  report.judges = all.map((id) => totals.get(id));
  if (
    !(await replaceTogether([
      [join(directory, "judgement.json"), `${JSON.stringify(judgement, null, 2)}\n`],
      [join(directory, "report.json"), `${JSON.stringify(report, null, 2)}\n`],
    ]))
  ) {
    console.error("Could not save the judgement.");
    return 1;
  }
  console.log(lines.join("\n"));
  return 0;
}

/** @param {string[]} args */
export async function playtestJudge(args) {
  let options;
  try {
    options = parseArgs({
      args,
      allowPositionals: true,
      options: {
        seeded: { type: "boolean" },
        judge: { type: "string", multiple: true },
        "tie-break": { type: "string" },
      },
    });
    const { seeded: isSeeded, judge = [], "tie-break": tieBreak } = options.values;
    const ids = [...judge, ...(tieBreak === undefined ? [] : [tieBreak])];
    if (!ids.every((id) => modelId.test(id))) throw new Error("Invalid model id");
    if (
      isSeeded
        ? options.positionals.length || tieBreak !== undefined || !judge.length
        : options.positionals.length !== 1 || judge.length !== 2 || tieBreak === undefined
    )
      throw new Error("Unexpected arguments");
  } catch {
    console.error(usage);
    return 2;
  }
  const apiKey = process.env.VERCEL_AI_GATEWAY_API_KEY?.trim();
  if (!apiKey) {
    console.error("Set VERCEL_AI_GATEWAY_API_KEY to judge through the AI gateway.");
    return 2;
  }
  const { seeded: isSeeded, judge = [], "tie-break": tieBreak } = options.values;
  if (isSeeded) {
    /** @type {Map<string, Total>} */
    const totals = new Map();
    return seeded(await gatewayJudge(apiKey, totals), judge, totals);
  }
  let directory;
  try {
    directory = await setDirectory(options.positionals[0]);
  } catch {
    console.error(usage);
    return 2;
  }
  return judgeSet(directory, judge, /** @type {string} */ (tieBreak), (totals) =>
    gatewayJudge(apiKey, totals),
  );
}
