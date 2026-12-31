#!/usr/bin/env node
// pnpm run goldens:regenerate: replays the goldens a change can affect and accepts their mismatches.
// Each golden is a unit: a scenario of a pack under the worlds root (with the pack's conformance checks as
// one more unit per pack), a recorded Wave 1 long run (scripts/ci/qualify-wave1-long-runs.mjs) and a scenario of a
// frozen pack under packages/simulator/test/fixtures/ (a directory with manifest.json and goldens/). A
// unit whose pack bytes, scenario, reference and simulation code all match a proof in the ledger
// (scripts/lib/golden-proofs.mjs) is skipped, and all are when the checkout changes no input from the
// origin/main it holds, whose checks replayed them; every other one is replayed, side by side in forked
// workers (scripts/lib/golden-replay-worker.mjs), with the checks the simulator's tests make. Each
// goldens/<scenario>.actual.json a golden-match failure names is moved over its reference, and each
// long-run reference whose bytes differ is rewritten; the failed units are replayed again. Any other
// failure, a refused, crashed or failing long run (one that fails a check of
// scripts/ci/qualify-wave1-long-run-checks.mjs) or a second failure leaves every reference exactly as
// it was. Each pack under the worlds root must have some rule emit an intent in some scenario; that
// rule-intent check is made over every scenario, from the replays and the proofs of the rest. A proof
// is recorded with the inputs as they were when the unit was replayed, and only while they still are.
// First it writes the engine's list of commands, events and reducers, packages/simulator/engine-list/,
// which no reference holds, and names each entry that changed; --engine-list does only that.
// Options: --all replays whatever is unproven, though nothing differs from main;
// --jobs=<n> lowers how many simulations run at once; --scenario=<name> replays each scenario or long run of that name and --scenario=<pack>/<name> (the pack as the command's lines print it,
// <pack>/long-runs/<name> for a long run) just that one, whatever is recorded; --proofs=<dir> names the
// ledger, by default .scenario-outputs/goldens-proofs/. The full outputs stay under the
// checkout's .scenario-outputs/<pack path>/<scenario>/, git-ignored, for review.
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import "../packages/simulator/cli/typescript-hooks.mjs";
import {
  changedReplayInputs,
  codeDigest,
  decide,
  directoryDigest,
  fileDigest,
  namesDigest,
  PARTS,
  packDigest,
  recordProof,
  replayLimit,
} from "./lib/golden-proofs.mjs";

const { WAVE1_LONG_RUNS } = await import("./ci/qualify-wave1-long-runs.mjs");
// The packs every pull request replays in workerd too; their scenarios replay there here as well.
const { SMALL_PACKS } = await import("../packages/simulator/test/conformance/pack-source.ts");

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SIMULATOR = join(REPO_ROOT, "packages", "simulator");
const WORKER = join(import.meta.dirname, "lib", "golden-replay-worker.mjs");
const ACTUAL = ".actual.json";
const GOLDEN_CHECK = "golden-match";
// A scenario without a reference also fails the layout check; that line is accepted together with the
// golden-match actual the replay wrote for the same scenario of the same pack.
const MISSING_GOLDEN =
  /^(?:\w+: )?pack "([^"]+)": check "scenario-golden-layout": scenario (\S+) has no golden$/;

function option(name) {
  const prefix = `--${name}=`;
  return process.argv
    .slice(2)
    .filter((arg) => arg.startsWith(prefix))
    .map((arg) => arg.slice(prefix.length));
}
const unknown = process.argv
  .slice(2)
  .filter(
    (arg) =>
      arg !== "--all" &&
      arg !== "--engine-list" &&
      !/^--(?:worlds|jobs|scenario|proofs)=./.test(arg),
  );
// The worlds root is always the checkout's worlds/, whatever the environment holds; only an explicit
// `--worlds=<dir>` argument (the command's journey tests, on a temporary copy) names another one.
const worldsArgument = option("worlds").at(-1);
const WORLDS = resolve(worldsArgument ?? join(REPO_ROOT, "worlds"));
// The test fixture packs are the checkout's; a run on another worlds root leaves them alone.
const FIXTURES = worldsArgument === undefined ? join(SIMULATOR, "test", "fixtures") : null;
const ROOTS = FIXTURES === null ? [WORLDS] : [WORLDS, FIXTURES];
const PROOFS = resolve(
  option("proofs").at(-1) ?? join(REPO_ROOT, ".scenario-outputs", "goldens-proofs"),
);
const requestedJobs = option("jobs").at(-1);
const SELECTED = new Set(option("scenario"));

const started = performance.now();
const seconds = (from, to = performance.now()) => `${((to - from) / 1000).toFixed(1)} s`;
const log = (line) => console.info(`goldens:regenerate: ${line}`);

/** Every goldens/*.actual.json under the roots, with its bytes. */
function actualFiles(directory = null, found = new Map()) {
  if (directory === null) {
    for (const root of ROOTS) actualFiles(root, found);
    return found;
  }
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) actualFiles(path, found);
    else if (basename(directory) === "goldens" && entry.name.endsWith(ACTUAL))
      found.set(path, readFileSync(path));
  }
  return found;
}

function describe(name, messages) {
  const lines = messages.flatMap((message) => String(message ?? "").split("\n"));
  const problems = lines.filter((line) => /^(?:\w+: )?pack "/.test(line));
  return {
    name,
    problems,
    checks: [...new Set(problems.map((line) => /check "([^"]+)"/.exec(line)?.[1] ?? "unknown"))],
    actuals: problems.flatMap((line) => {
      const path = / was written to (\S+?\.actual\.json)/.exec(line)?.[1];
      return path === undefined ? [] : [resolve(path)];
    }),
  };
}

/** True for a golden-match line naming its actual reference, or a missing-golden layout line. */
const mismatchLine = (line) =>
  line.includes(`check "${GOLDEN_CHECK}"`) ? line.includes(ACTUAL) : MISSING_GOLDEN.test(line);

/**
 * True when every failure is a golden mismatch: each failure line is a golden-match line naming its
 * actual reference, or a missing-golden layout line whose scenario has such an actual. A failure that
 * names no check (a build, import or assertion error) is not a golden mismatch.
 */
function onlyGoldenMismatches(failures) {
  const actuals = new Set(failures.flatMap((failure) => failure.actuals));
  const accepted = (line) => {
    if (line.includes(`check "${GOLDEN_CHECK}"`)) return line.includes(ACTUAL);
    const missing = MISSING_GOLDEN.exec(line);
    if (missing === null) return false;
    const [, pack, scenario] = missing;
    return [...actuals].some(
      (actual) =>
        basename(actual) === `${scenario}${ACTUAL}` && basename(dirname(dirname(actual))) === pack,
    );
  };
  return failures.every(
    (failure) => failure.problems.length > 0 && failure.problems.every(accepted),
  );
}

function isAcceptable(actual) {
  const within = (root) => {
    const inside = relative(root, actual);
    return !inside.startsWith(`..${sep}`) && inside !== ".." && !inside.startsWith(sep);
  };
  return (
    ROOTS.some(within) &&
    basename(dirname(actual)) === "goldens" &&
    basename(actual).endsWith(ACTUAL)
  );
}

function summary(failures) {
  return failures
    .map((failure) => {
      const checks = failure.checks.length === 0 ? "" : ` (check ${failure.checks.join(", ")})`;
      return `  - ${failure.name}${checks}`;
    })
    .join("\n");
}

const before = actualFiles();
const goldens = new Map();

/** Puts every reference and *.actual.json back to the bytes they had before this command started. */
function restore() {
  for (const [path, bytes] of goldens) {
    if (bytes === null) rmSync(path, { force: true });
    else writeFileSync(path, bytes);
  }
  for (const path of actualFiles().keys()) if (!before.has(path)) rmSync(path, { force: true });
  for (const [path, bytes] of before) writeFileSync(path, bytes);
}

const rewritten = { conformance: 0, "long runs": 0, fixtures: 0 };
/** Writes a reference, keeping its earlier bytes (null when it was missing) for restore(). */
function rewrite(golden, phase, write) {
  rewritten[phase] += 1;
  let bytes = null;
  try {
    bytes = readFileSync(golden);
  } catch {}
  if (!goldens.has(golden)) goldens.set(golden, bytes);
  write();
  console.info(`goldens:regenerate: accepted ${relative(process.cwd(), golden)}`);
}

/** Every directory under `root` holding a manifest.json, as the conformance suite discovers packs. */
function discoverPacks(root, found = []) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isDirectory()) continue;
    const directory = join(root, entry.name);
    if (existsSync(join(directory, "manifest.json"))) found.push(directory);
    discoverPacks(directory, found);
  }
  return found.sort();
}

/** Every pack with references under the fixtures root: a directory with manifest.json and goldens/. */
const fixturePacks = (root) =>
  discoverPacks(root).filter((directory) => {
    try {
      return statSync(join(directory, "goldens")).isDirectory();
    } catch {
      return false;
    }
  });

/** The scenario names of a pack: scenarios/<name>.json. */
function scenarioNames(directory) {
  try {
    return readdirSync(join(directory, "scenarios"), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json") && entry.name !== ".json")
      .map((entry) => entry.name.slice(0, -".json".length))
      .sort();
  } catch {
    return [];
  }
}

/** The recorded output size of a reference, to start the longest replays first. */
function recordedSize(file) {
  try {
    const size = JSON.parse(readFileSync(file, "utf8")).size;
    return Number.isFinite(size) ? size : Number.MAX_SAFE_INTEGER;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

const slashed = (path) => path.split(sep).join("/");

/**
 * Every unit: `{ id, label, phase, selectors, coverage, needs, request, golden, estimate, parts }`.
 * `selectors` are the --scenario values that name it, `coverage` the worlds pack whose rule-intent
 * check it feeds (null for none) and `needs` the facts its proof must hold for that check. `request` is
 * what the worker replays, `golden` the reference file a long run's bytes are compared with, and
 * `parts()` the digests of what the unit depends on but the code.
 */
function units() {
  const found = [];
  const scenario = (root, tag, directory, name, workers, phase) => {
    const pack = slashed(relative(root, directory));
    const shown = tag === "worlds" ? pack : slashed(relative(REPO_ROOT, directory));
    const golden = join(directory, "goldens", `${name}.json`);
    found.push({
      id: `${tag} ${pack} scenario ${name} ${workers ? "node+workerd" : "node"}`,
      label: `${shown} scenario ${name}`,
      phase,
      selectors: [name, `${shown}/${name}`],
      coverage: tag === "worlds" ? directory : null,
      needs: tag === "worlds" ? ["intents"] : [],
      request: { kind: "scenario", directory, scenario: name, workers },
      estimate: recordedSize(golden),
      parts: () => ({
        pack: packDigest(directory),
        scenario: fileDigest(join(directory, "scenarios", `${name}.json`)),
        reference: fileDigest(golden),
      }),
    });
  };
  for (const directory of discoverPacks(WORLDS)) {
    const pack = slashed(relative(WORLDS, directory));
    found.push({
      id: `worlds ${pack} pack checks`,
      label: `${pack} pack checks`,
      phase: "conformance",
      selectors: [],
      coverage: directory,
      needs: ["ruleIds"],
      request: { kind: "pack-checks", directory },
      estimate: 0,
      // The pack's checks read which references exist (the layout check), not their bytes.
      parts: () => ({
        pack: packDigest(directory),
        scenario: directoryDigest(join(directory, "scenarios")),
        reference: namesDigest(join(directory, "goldens"), (name) => name.endsWith(ACTUAL)),
      }),
    });
    const workers = SMALL_PACKS.includes(basename(directory));
    for (const name of scenarioNames(directory))
      scenario(WORLDS, "worlds", directory, name, workers, "conformance");
  }
  const checkoutWorlds = join(REPO_ROOT, "worlds");
  for (const item of WAVE1_LONG_RUNS) {
    if (!item.referenceFile) continue;
    const at = (file) => join(WORLDS, relative(checkoutWorlds, file));
    const packDirectory = at(item.packDirectory);
    const scenarioFile = at(item.scenarioFile);
    const referenceFile = at(item.referenceFile);
    if (!existsSync(scenarioFile)) continue;
    const label = slashed(relative(WORLDS, scenarioFile));
    found.push({
      id: `worlds long run ${label}`,
      label: `long run ${label}`,
      phase: "long runs",
      selectors: [basename(scenarioFile, ".json"), label.slice(0, -".json".length)],
      coverage: null,
      needs: [],
      request: { kind: "long-run", packDirectory, scenarioFile, label },
      golden: referenceFile,
      estimate: recordedSize(referenceFile),
      parts: () => ({
        pack: packDigest(packDirectory),
        scenario: fileDigest(scenarioFile),
        reference: fileDigest(referenceFile),
      }),
    });
  }
  if (FIXTURES !== null)
    for (const directory of fixturePacks(FIXTURES))
      for (const name of scenarioNames(directory))
        scenario(FIXTURES, "fixtures", directory, name, false, "fixtures");
  return found;
}

const children = new Set();
/** Kills every worker and what it started (workerd), each worker leading its own process group. */
function killWorkers() {
  for (const child of children) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
  children.clear();
}

/**
 * A worker's answer for one unit, sent once the worker said it is ready; a worker that exits first, or
 * that cannot be started or sent the unit, answers with a fatal failure.
 */
function send(child, request) {
  return new Promise((resolveAnswer) => {
    const settle = (answer) => {
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
      resolveAnswer(answer);
    };
    const crashed = (message) => {
      // A worker that failed is never asked again; kill it (and its workerd) in case it still runs.
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      settle({ ok: false, fatal: true, crashed: true, messages: [message] });
    };
    const onError = (error) => crashed(`the replay worker failed: ${error?.message ?? error}`);
    const onExit = (code, signal) =>
      crashed(`the replay worker exited (${signal ?? `exit ${code}`})`);
    const deliver = () =>
      child.send(request, (error) => {
        if (error) onError(error);
      });
    const onMessage = (message) => {
      if (message?.ready) {
        child.ready = true;
        deliver();
        return;
      }
      settle(message);
    };
    child.on("message", onMessage);
    child.on("exit", onExit);
    child.on("error", onError);
    if (child.ready) deliver();
  });
}

/** True when a failure can still turn out to be a golden mismatch once every unit has answered. */
const mayBeMismatch = (answer) =>
  !answer.fatal && describe("", answer.messages).problems.every(mismatchLine);

/**
 * Replays `list` with at most `jobs` workers, longest recorded output first, and returns each unit's
 * answer with its timing. After a failure that is no golden mismatch, no further unit starts and the
 * running ones are stopped.
 */
async function replay(list, jobs) {
  const queue = [...list].sort((a, b) => b.estimate - a.estimate);
  const answers = new Map();
  let stopped = false;
  const lane = async () => {
    let child = null;
    for (let unit = queue.shift(); unit !== undefined && !stopped; unit = queue.shift()) {
      const from = performance.now();
      if (child === null) {
        child = fork(WORKER, [], {
          cwd: REPO_ROOT,
          detached: true,
          stdio: ["ignore", "inherit", "inherit", "ipc"],
          env: { ...process.env, CLOCKGROVE_CONFORMANCE_WORLDS: WORLDS },
        });
        // An error between two units has no request to fail; the next send() reports the dead worker.
        child.on("error", () => {});
        children.add(child);
      }
      const answer = await send(child, unit.request);
      const to = performance.now();
      if (stopped && answer.crashed) break;
      answers.set(unit, { ...answer, from, to });
      const differs = answer.ok
        ? unit.golden !== undefined && !sameBytes(unit.golden, answer.reference)
        : mayBeMismatch(answer);
      const outcome = differs ? "differs from its reference" : answer.ok ? "matches" : "failed";
      log(`${unit.label} ${outcome} (${seconds(from, to)})`);
      if (answer.crashed) {
        children.delete(child);
        child = null;
      }
      if (!answer.ok && !mayBeMismatch(answer)) {
        stopped = true;
        killWorkers();
      }
    }
    if (child !== null) {
      children.delete(child);
      if (child.connected) child.disconnect();
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(jobs, list.length)) }, lane));
  return new Map(list.filter((unit) => answers.has(unit)).map((unit) => [unit, answers.get(unit)]));
}

function sameBytes(file, base64) {
  try {
    return Buffer.compare(readFileSync(file), Buffer.from(base64, "base64")) === 0;
  } catch {
    return false;
  }
}

class Failure extends Error {
  constructor(message, exitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** The failures among `answers`: fatal ones throw, the rest are returned described. */
function failuresOf(answers) {
  const fatal = [...answers].filter(([, answer]) => !answer.ok && answer.fatal);
  if (fatal.length > 0)
    throw new Failure(fatal.map(([, answer]) => answer.messages.join("\n")).join("\n"), 70);
  return [...answers]
    .filter(([, answer]) => !answer.ok)
    .map(([unit, answer]) => ({ unit, ...describe(unit.label, answer.messages) }));
}

/** The wall time of each phase's replays: first start to last end. */
function phaseTimes(answers, pass) {
  const spans = new Map();
  for (const [unit, { from, to }] of answers) {
    const span = spans.get(unit.phase) ?? { from, to, count: 0 };
    spans.set(unit.phase, {
      from: Math.min(span.from, from),
      to: Math.max(span.to, to),
      count: span.count + 1,
    });
  }
  for (const [phase, span] of spans)
    log(`phase ${pass}, ${phase}: ${span.count} unit(s) in ${seconds(span.from, span.to)}`);
}

/**
 * The units a replay proved, each with the digests of the inputs that replay checked (taken before it
 * started) and the facts it found. A proof is recorded only while those inputs are still as they were:
 * a file edited during the run, or a reference that restore() put back, is replayed next time.
 */
const proven = [];
let code = null;
const factsOf = (answer) =>
  Object.fromEntries(
    ["intents", "ruleIds"].filter((key) => key in answer).map((key) => [key, answer[key]]),
  );
function prove(unit, digests, answer) {
  proven.push({ unit, digests, facts: factsOf(answer) });
}
function recordProven() {
  for (const { unit, digests, facts } of proven.splice(0)) {
    try {
      const now = unit.parts();
      const moved = PARTS.filter((part) => part !== "code" && now[part] !== digests[part]);
      if (moved.length > 0) {
        log(
          `not recording the proof of ${unit.label}: its ${moved.join(", ")} changed since it was replayed`,
        );
        continue;
      }
      recordProof(PROOFS, unit.id, digests, facts);
    } catch (error) {
      log(`could not record the proof of ${unit.label} in ${PROOFS}: ${error.message}`);
    }
  }
}

function fail(message, exitCode) {
  killWorkers();
  restore();
  recordProven();
  console.error(`goldens:regenerate: ${message}\nNo file under ${ROOTS.join(" or ")} was changed.`);
  process.exitCode = exitCode;
}

for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    fail(`stopped by ${signal}`, 130);
    process.exit();
  });

/**
 * The rule-intent check conformance.test.ts makes on each pack under the worlds root: some rule of the
 * pack emits an intent in some scenario. Each scenario's rule ids come from its replay in this run or
 * from its proof; a pack with a scenario that has neither (one --scenario left out and never proven)
 * is named as not checked.
 */
function checkRuleIntents(all, answered) {
  const packs = new Map();
  for (const unit of all) {
    if (unit.coverage === null) continue;
    const pack = packs.get(unit.coverage) ?? { ruleIds: undefined, emitted: new Set(), unknown: 0 };
    packs.set(unit.coverage, pack);
    const facts = answered.get(unit) ?? unit.proof;
    if (unit.request.kind === "pack-checks") pack.ruleIds = facts?.ruleIds;
    else if (!Array.isArray(facts?.intents)) pack.unknown += 1;
    else for (const id of facts.intents) pack.emitted.add(id);
  }
  const failing = [];
  const unchecked = [];
  for (const [directory, pack] of packs) {
    const name = slashed(relative(WORLDS, directory));
    if (pack.ruleIds === undefined || pack.unknown > 0) unchecked.push(name);
    else if (pack.ruleIds.length > 0 && !pack.ruleIds.some((id) => pack.emitted.has(id)))
      failing.push(
        `  - ${name} (check rule-intent-coverage): no rule of the pack emits an intent in any committed scenario`,
      );
  }
  if (unchecked.length > 0)
    log(
      `rule-intent coverage not checked for ${unchecked.join(", ")}: some scenarios were neither replayed nor proven`,
    );
  if (failing.length > 0)
    throw new Failure(
      `a pack failed a check other than a golden mismatch:\n${failing.join("\n")}`,
      1,
    );
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function main() {
  if (unknown.length > 0) throw new Failure(`unknown argument ${unknown.join(" ")}`, 1);
  if (requestedJobs !== undefined && !/^[1-9][0-9]*$/.test(requestedJobs))
    throw new Failure(`--jobs takes a positive whole number, not ${requestedJobs}`, 1);
  // Written from the code, not from a replay, so a failed replay leaves it right.
  if (worldsArgument === undefined) {
    const { ENGINE_LIST, writeEngineList } = await import(
      "../packages/simulator/cli/engine-list.ts"
    );
    const changes = writeEngineList();
    for (const change of changes) log(`engine list: ${change}`);
    log(
      `${relative(process.cwd(), ENGINE_LIST)} ${changes.length > 0 ? "rewritten" : "is current"}`,
    );
  }
  if (process.argv.includes("--engine-list")) return;
  const planning = performance.now();
  code = await codeDigest(REPO_ROOT);
  log(`simulation code ${code.digest.slice(0, 12)} over ${code.files.length} source files`);
  // A run that names its own worlds, ledger or scenario asked for those, whatever main holds.
  if (process.argv.slice(2).every((arg) => arg.startsWith("--jobs="))) {
    const changed = changedReplayInputs(REPO_ROOT, code.files);
    if (changed?.length === 0) {
      log(
        "nothing to replay: no input of a golden differs from origin/main (--all replays anyway).",
      );
      return;
    }
    log(
      changed === null
        ? "cannot compare with origin/main, so every unproven golden replays"
        : `${changed.length} input(s) differ from origin/main, first ${changed[0]}`,
    );
  }
  const all = units();
  if (SELECTED.size > 0) {
    const missing = [...SELECTED].filter(
      (name) => !all.some((unit) => unit.selectors.includes(name)),
    );
    if (missing.length > 0)
      throw new Failure(`no scenario or long run is named ${missing.join(", ")}`, 1);
  }
  const chosen = [];
  for (const unit of all) {
    unit.digests = { ...unit.parts(), code: code.digest };
    const decision = decide(PROOFS, unit.id, unit.digests, unit.needs);
    unit.proof = decision.proof;
    if (SELECTED.size > 0) {
      const named = unit.selectors.filter((selector) => SELECTED.has(selector));
      if (named.length > 0) {
        log(`replay ${unit.label}: named by --scenario=${named.join(", --scenario=")}`);
        chosen.push(unit);
      }
      continue;
    }
    log(`${decision.replay ? "replay" : "skip"} ${unit.label}: ${decision.reason}`);
    if (decision.replay) chosen.push(unit);
  }
  log(`phase plan: ${seconds(planning)}`);
  if (chosen.length === 0) {
    checkRuleIntents(all, new Map());
    log(
      `nothing to replay: all ${all.length} unit(s) are proven for their current inputs (${seconds(started)} in all).`,
    );
    return;
  }
  const limit = replayLimit(requestedJobs === undefined ? undefined : Number(requestedJobs));
  log(
    `replaying ${chosen.length} of ${all.length} unit(s), ${Math.min(limit.jobs, chosen.length)} at a time (limit from ${limit.processors} processors and ${limit.memoryGiB.toFixed(1)} GiB available memory${requestedJobs === undefined ? "" : `, --jobs=${requestedJobs}`})`,
  );

  const replaying = performance.now();
  const first = await replay(chosen, limit.jobs);
  phaseTimes(first, "replay");
  log(`phase replay: ${seconds(replaying)}`);
  const failures = failuresOf(first);
  const longRuns = [...first].filter(
    ([unit, answer]) =>
      answer.ok && unit.golden !== undefined && !sameBytes(unit.golden, answer.reference),
  );
  const answered = new Map();
  for (const [unit, answer] of first)
    if (answer.ok && !longRuns.some(([other]) => other === unit)) {
      answered.set(unit, answer);
      prove(unit, unit.digests, answer);
    }
  if (failures.length > 0 && !onlyGoldenMismatches(failures))
    throw new Failure(
      `a replay failed for a reason other than a golden mismatch:\n${summary(failures)}`,
      1,
    );
  const actuals = [...new Set(failures.flatMap((failure) => failure.actuals))];
  const outside = actuals.filter((actual) => !isAcceptable(actual));
  if (failures.length > 0 && (actuals.length === 0 || outside.length > 0))
    throw new Failure(
      `refusing to move these actual references: ${outside.join(", ") || "(none named)"}`,
      1,
    );

  for (const actual of actuals) {
    const golden = `${actual.slice(0, -ACTUAL.length)}.json`;
    const { unit } = failures.find((failure) => failure.actuals.includes(actual));
    rewrite(golden, unit.phase, () => renameSync(actual, golden));
  }
  for (const [unit, answer] of longRuns) {
    const bytes = Buffer.from(answer.reference, "base64");
    rewrite(unit.golden, unit.phase, () => {
      mkdirSync(dirname(unit.golden), { recursive: true });
      writeFileSync(unit.golden, bytes);
    });
    answered.set(unit, answer);
    // Proven for the reference it wrote; restore() putting the old one back leaves it unrecorded.
    prove(unit, { ...unit.digests, reference: sha256(bytes) }, answer);
  }

  if (failures.length > 0) {
    const confirming = performance.now();
    const again = failures.map((failure) => failure.unit);
    // The confirming replay checks the references just accepted: its proof records them.
    const checked = new Map(again.map((unit) => [unit, { ...unit.parts(), code: code.digest }]));
    const second = await replay(again, limit.jobs);
    log(`phase confirm: ${seconds(confirming)}`);
    const still = failuresOf(second);
    if (still.length > 0)
      throw new Failure(
        `a replay still fails after accepting the references:\n${summary(still)}`,
        1,
      );
    for (const [unit, answer] of second) {
      answered.set(unit, answer);
      prove(unit, checked.get(unit), answer);
    }
    for (const path of actualFiles().keys()) rmSync(path, { force: true });
  }
  checkRuleIntents(all, answered);
  recordProven();
  log(
    goldens.size === 0
      ? "every replayed reference already matches; none was changed."
      : `${goldens.size} reference(s) rewritten (${rewritten.conformance} conformance, ${rewritten["long runs"]} long-run, ${rewritten.fixtures} fixture); their diff shows which parts changed, and the failures above name both full outputs.`,
  );
  log(
    `${chosen.length} unit(s) replayed, ${all.length - chosen.length} ${SELECTED.size > 0 ? "not named" : "skipped"}, ${seconds(started)} in all.`,
  );
}

try {
  await main();
} catch (error) {
  if (error instanceof Failure) fail(error.message, error.exitCode);
  else fail(error instanceof Error ? (error.stack ?? error.message) : String(error), 70);
} finally {
  killWorkers();
}
