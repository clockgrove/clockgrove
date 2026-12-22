import { createHash, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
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
/** @typedef {{costMicrousd: number|null, inputTokens: number|null, outputTokens: number|null}} Spent */
/** @typedef {Spent & ({ok: true, output: unknown} | {ok: false, error: unknown})} Try */
/** @typedef {(id: string, transcript: string, items: readonly Dimension[]) => Promise<Try>} Ask */
/** @typedef {{scores: Record<string, Score>} | {scores?: undefined, reason: string, tries: number}} Outcome */

const TRIES = 3;
// Before the 2nd and the 3rd try; a timed-out try has already waited its 30 seconds.
const WAITS_MS = [1000, 2000];
// Statuses a repeated request can still succeed on; any other 4xx is the request's own fault.
const PASSING_4XX = [408, 409, 429];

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

/** @param {unknown} value */
const count = (value) =>
  Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0
    ? /** @type {number} */ (value)
    : null;

/**
 * The tokens and reported cost of a gateway call's end event, all unknown when it never ended.
 * @param {any} ended @returns {Spent}
 */
function spent(ended) {
  const usage = ended?.totalUsage ?? ended?.usage;
  const reported = ended?.providerMetadata?.gateway?.cost;
  const usd = typeof reported === "string" || typeof reported === "number" ? Number(reported) : NaN;
  return {
    costMicrousd: Number.isFinite(usd) && usd >= 0 ? Math.round(usd * 1_000_000) : null,
    inputTokens: count(usage?.inputTokens),
    outputTokens: count(usage?.outputTokens),
  };
}

/**
 * Asks once through the AI gateway. Usage and cost come from `onEnd`, which fires before the
 * answer is parsed, so an answer that fails to parse still reports what it cost.
 * @param {string} apiKey @returns {Promise<Ask>}
 */
async function gatewayJudge(apiKey) {
  const { createGateway, generateText, Output, jsonSchema } = await import("ai");
  const gateway = createGateway({ apiKey });
  return async (id, transcript, items) => {
    /** @type {unknown} */
    let ended = null;
    // As in scripts/ci/judge-rubric-pilot.mjs (#1411): each assessment gets 30 seconds.
    const signal = AbortSignal.timeout(30_000);
    try {
      const result = await generateText({
        model: gateway(id),
        system: `${RUBRIC}\nReturn exactly these items: ${items.join(", ")}.`,
        prompt: transcript,
        output: Output.object({ schema: jsonSchema(/** @type {any} */ (answerSchema(items))) }),
        maxRetries: 0,
        abortSignal: signal,
        onEnd: (event) => {
          ended = event;
        },
      });
      return { ...spent(ended), ok: true, output: result.output };
    } catch (error) {
      return { ...spent(ended), ok: false, error: signal.aborted ? signal.reason : error };
    }
  };
}

/** @param {unknown} error */
function retryable(error) {
  const failure = /** @type {any} */ (error);
  const status = failure?.statusCode ?? failure?.cause?.statusCode;
  return !(
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    !PASSING_4XX.includes(status)
  );
}

/** @param {unknown} error */
function reasonOf(error) {
  const failure = /** @type {any} */ (error);
  if (failure?.name === "TimeoutError") return "timed out after 30 s";
  return String(failure?.message ?? failure)
    .replace(/\s+/gu, " ")
    .trim();
}

/** @param {string} text */
const hashOf = (text) => createHash("sha256").update(text).digest("hex");

/** @param {number} tries */
const triesText = (tries) => `${tries} ${tries === 1 ? "try" : "tries"}`;

/** @param {number} reused */
const reusedLine = (reused) => `Reused ${reused} saved answer${reused === 1 ? "" : "s"}.`;

/** Raised when a try cannot be added to the call ledger. */
class LedgerUnsaved extends Error {}

/**
 * The call ledger: one JSON line per gateway try, appended as each try ends. A try whose answer
 * passed the answer check holds that answer, so a later run asks again only for what is missing.
 */
class Ledger {
  /**
   * @param {string} path @param {Record<string, any>[]} entries
   * @param {boolean} unended whether the file's last line has no newline yet
   */
  constructor(path, entries, unended) {
    this.path = path;
    this.entries = entries;
    this.reused = 0;
    this.unended = unended;
  }

  /**
   * A missing ledger is empty; one that exists but cannot be read is printed and gives null, so
   * no call is asked again that a saved answer may already hold.
   * @param {string} path @returns {Promise<Ledger|null>}
   */
  static async open(path) {
    let text;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== "ENOENT") {
        console.error(`Could not read the call ledger ${path}.`);
        return null;
      }
      text = "";
    }
    /** @type {Record<string, any>[]} */
    const entries = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry && typeof entry === "object" && !Array.isArray(entry)) entries.push(entry);
      } catch {
        // An unreadable line is skipped.
      }
    }
    return new Ledger(path, entries, text !== "" && !text.endsWith("\n"));
  }

  /**
   * A saved answer that still passes the answer check, or else up to three tries, each saved.
   * @param {Ask} ask @param {string} id @param {string} transcript @param {readonly Dimension[]} items
   * @returns {Promise<Outcome>}
   */
  async answer(ask, id, transcript, items) {
    const hash = hashOf(transcript);
    const asked = JSON.stringify(items);
    for (const entry of [...this.entries].reverse()) {
      if (
        entry.rubricVersion !== RUBRIC_VERSION ||
        entry.judge !== id ||
        entry.transcript !== hash ||
        JSON.stringify(entry.items) !== asked ||
        !("output" in entry)
      )
        continue;
      try {
        const scores = checkAnswer(entry.output, items, transcript);
        this.reused++;
        return { scores };
      } catch {
        // A saved answer the current transcript no longer supports is asked again.
      }
    }
    let reason = "";
    for (let tries = 1; tries <= TRIES; tries++) {
      if (tries > 1) await sleep(WAITS_MS[tries - 2]);
      const result = await ask(id, transcript, items);
      /** @type {Record<string, Score>|undefined} */
      let scores;
      /** @type {unknown} */
      let error;
      if (result.ok)
        try {
          scores = checkAnswer(result.output, items, transcript);
        } catch (failure) {
          error = failure;
        }
      else error = result.error;
      const entry = {
        rubricVersion: RUBRIC_VERSION,
        judge: id,
        transcript: hash,
        items: [...items],
        costMicrousd: result.costMicrousd,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        ...(scores && result.ok ? { output: result.output } : { error: reasonOf(error) }),
      };
      // A last line without its newline (an answer cut short, or a hand-edited file) is ended
      // first, so this try starts a line of its own.
      try {
        await appendFile(this.path, `${this.unended ? "\n" : ""}${JSON.stringify(entry)}\n`, {
          mode: 0o600,
        });
        this.unended = false;
      } catch {
        this.unended = true;
        throw new LedgerUnsaved();
      }
      this.entries.push(entry);
      if (scores) return { scores };
      reason = reasonOf(error);
      if (!retryable(error)) return { reason, tries };
    }
    return { reason, tries: TRIES };
  }

  /**
   * Every saved try of a judge on the current rubric and these transcripts, from any run.
   * @param {string} id @param {Set<string>} hashes @returns {Total}
   */
  total(id, hashes) {
    const total = emptyTotal();
    for (const entry of this.entries) {
      if (entry.rubricVersion !== RUBRIC_VERSION || entry.judge !== id) continue;
      if (!hashes.has(entry.transcript)) continue;
      total.calls++;
      const cost = count(entry.costMicrousd);
      if (cost === null) total.unknownCalls++;
      else total.knownCostMicrousd += cost;
      total.inputTokens = addTokens(total.inputTokens, entry.inputTokens);
      total.outputTokens = addTokens(total.outputTokens, entry.outputTokens);
    }
    return total;
  }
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
 * Calibration holds `playtests/judges/.judgement.lock` the same way, so two `--seeded` commands
 * never ask for, or count the cost of, the same judge's seeds at once.
 * @param {string} directory @param {() => Promise<number>} judge
 * @param {string} [what] what the lock guards, for the refusal
 * @returns {Promise<number>}
 */
async function locked(directory, judge, what = "this set") {
  const lock = join(directory, ".judgement.lock");
  try {
    await writeFile(lock, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (/** @type {any} */ (error)?.code !== "EEXIST") {
      console.error("Could not save the judgement.");
      return 1;
    }
    console.error(
      `Refused: ${lock} exists, so another judge command may be running on ${what}. Delete it if no other judge command is running on that ${what === "this set" ? "set" : "seeded set"}.`,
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

/** @param {Ask} ask @param {string[]} judges */
async function seeded(ask, judges) {
  const lines = [];
  /** @type {string[]} */
  const errors = [];
  let reused = 0;
  const hashes = new Set(seeds.map((seed) => hashOf(seed.transcript)));
  for (const judge of judges) {
    const path = reportPath(judge);
    const ledgerPath = path.replace(/\.json$/u, ".calls.jsonl");
    const ledger = await Ledger.open(ledgerPath);
    if (!ledger) return 1;
    const scored = [];
    /** @type {{flaw: string, reason: string}[]} */
    const failures = [];
    try {
      await mkdir(dirname(ledgerPath), { recursive: true }).catch(() => {
        throw new LedgerUnsaved();
      });
      for (const seed of seeds) {
        const outcome = await ledger.answer(ask, judge, seed.transcript, DIMENSIONS);
        if (!outcome.scores) {
          failures.push({ flaw: seed.flaw, reason: outcome.reason });
          errors.push(
            `Judge ${judge} failed on the ${seed.flaw} seed after ${triesText(outcome.tries)}: ${outcome.reason}`,
          );
          continue;
        }
        const caught = flawCaught(outcome.scores[seed.flaw]);
        scored.push({ flaw: seed.flaw, name: seed.name, scores: outcome.scores, caught });
      }
    } catch (error) {
      if (!(error instanceof LedgerUnsaved)) throw error;
      console.error("Could not save the judgement.");
      return 1;
    }
    reused += ledger.reused;
    const caught = scored.filter((seed) => seed.caught).map((seed) => seed.flaw);
    const missed = scored.filter((seed) => !seed.caught).map((seed) => seed.flaw);
    const cost = ledger.total(judge, hashes);
    try {
      await writeFile(
        path,
        `${JSON.stringify({ rubricVersion: RUBRIC_VERSION, judge, seeds: scored, caught, missed, cost, failures }, null, 2)}\n`,
      );
    } catch {
      console.error(`Could not save ${path}.`);
      return 1;
    }
    const missing = failures.length
      ? `, missing ${failures.map((failure) => failure.flaw).join(", ")} (not admitted)`
      : "";
    lines.push(
      `Judge ${judge}: caught ${caught.length}/${seeds.length} (${caught.join(", ") || "none"}), missed ${missed.join(", ") || "none"}${missing}`,
      `Cost ${judge}: ${costLine(cost)}`,
    );
  }
  if (reused) lines.push(reusedLine(reused));
  console.log(lines.join("\n"));
  if (errors.length) console.error(errors.join("\n"));
  return errors.length ? 1 : 0;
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
 * @param {() => Promise<Ask>} connect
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
 * @param {() => Promise<Ask>} connect
 */
async function judgeLocked(directory, report, judges, tieBreak, calibration, transcripts, connect) {
  const all = [...judges, tieBreak];
  const ask = await connect();
  const ledger = await Ledger.open(join(directory, "judge-calls.jsonl"));
  if (!ledger) return 1;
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
  /** @type {{judge: string, player: number, transcript: string, reason: string}[]} */
  const failures = [];
  /** @type {string[]} */
  const errors = [];
  try {
    for (const { player, transcript, text } of transcripts) {
      /** @param {string} judge @param {Outcome} outcome */
      const failed = (judge, outcome) => {
        if (outcome.scores) return;
        failures.push({ judge, player, transcript, reason: outcome.reason });
        errors.push(
          `Judge ${judge} failed on player ${player} (${transcript}) after ${triesText(outcome.tries)}: ${outcome.reason}`,
        );
      };
      const a = await ledger.answer(ask, first, text, DIMENSIONS);
      failed(first, a);
      const b = await ledger.answer(ask, second, text, DIMENSIONS);
      failed(second, b);
      /** @type {Dimension[]} */
      let items = [];
      /** @type {Record<string, Score>} */
      let c = {};
      let tieBreakFailed = false;
      if (a.scores && b.scores) {
        const [scoresA, scoresB] = [a.scores, b.scores];
        items = DIMENSIONS.filter((item) => disputed(scoresA[item], scoresB[item]));
        if (items.length) {
          const outcome = await ledger.answer(ask, tieBreak, text, items);
          failed(tieBreak, outcome);
          if (outcome.scores) c = outcome.scores;
          else tieBreakFailed = true;
        }
      }
      /** @type {Record<string, unknown>} */
      const dimensions = {};
      for (const item of DIMENSIONS) {
        const isDisputed = items.includes(item);
        const scoreA = a.scores?.[item];
        const scoreB = b.scores?.[item];
        const missing = !scoreA || !scoreB || (isDisputed && tieBreakFailed);
        const final = missing ? null : finalScore(scoreA, scoreB, isDisputed ? c[item] : undefined);
        dimensions[item] = {
          A: scoreA ?? null,
          B: scoreB ?? null,
          C: c[item] ?? null,
          disputed: isDisputed,
          final,
          ...(missing ? { missing: true } : {}),
        };
        const left = number(scoreA);
        const right = number(scoreB);
        if (left !== undefined && right !== undefined) {
          pairedA.push(left);
          pairedB.push(right);
        }
        const parts = [
          a.scores ? shown("A", scoreA) : "A missing",
          b.scores ? shown("B", scoreB) : "B missing",
        ];
        if (isDisputed)
          parts.push(
            `disagreement, tie-break ${tieBreakFailed ? "C missing" : shown("C", c[item])}`,
          );
        lines.push(
          `Player ${player} ${item}: ${parts.join(" | ")} → ${missing ? "missing" : final === null ? "n/a" : final}`,
        );
      }
      players.push({ player, transcript, dimensions });
    }
  } catch (error) {
    if (!(error instanceof LedgerUnsaved)) throw error;
    console.error("Could not save the judgement.");
    return 1;
  }
  const hashes = new Set(transcripts.map(({ text }) => hashOf(text)));
  /** @type {Map<string, Total>} */
  const totals = new Map(all.map((id) => [id, ledger.total(id, hashes)]));
  const agreement = kappa(pairedA, pairedB);
  lines.push(`Agreement (Cohen's kappa): ${agreement === null ? "n/a" : agreement.toFixed(2)}`);
  for (const id of all)
    lines.push(`Cost ${id}: ${costLine(/** @type {Total} */ (totals.get(id)))}`);
  for (const id of all)
    lines.push(
      flawLine(id, /** @type {{caught: string[], missed: string[]}} */ (calibration.get(id))),
    );
  if (ledger.reused) lines.push(reusedLine(ledger.reused));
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
    failures,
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
  if (errors.length) console.error(errors.join("\n"));
  return errors.length ? 1 : 0;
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
    const judges = join("playtests", "judges");
    try {
      await mkdir(judges, { recursive: true });
    } catch {
      console.error("Could not save the judgement.");
      return 1;
    }
    return locked(judges, async () => seeded(await gatewayJudge(apiKey), judge), "the seeded set");
  }
  let directory;
  try {
    directory = await setDirectory(options.positionals[0]);
  } catch {
    console.error(usage);
    return 2;
  }
  return judgeSet(directory, judge, /** @type {string} */ (tieBreak), () => gatewayJudge(apiKey));
}
