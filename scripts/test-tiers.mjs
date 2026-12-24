// Test tiers (docs/runbooks/testing.md, "Test tiers"). Every test file is described once, with its
// tier, the one claim it protects, its measured seconds and, above tier 0, why it is not tier 0:
// in a header at the top of the file itself (TIER_HEADER), or, for files listed before headers
// existed (issue 2092; #2046 moves them), in the test-tiers.json of its package or app, or in
// tests/test-tiers.json for the root tests. A header lets two changes each add a test without
// touching a common file. No Vitest import: the Vitest configs, the per-file limit and
// scripts/check-test-file-limit.mjs all load this module.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import path from "node:path";

export const root = path.resolve(import.meta.dirname, "..");
export const TIER_LIST = "test-tiers.json";
export const TIERS = [0, 1, 2];
/** A test file, as the tier lists and scripts/check-test-file-limit.mjs count them. */
export const TEST_FILE = /\.test\.[cm]?[jt]sx?$/u;

/** The directory whose tier list holds `file` (absolute): its nearest ancestor with a list. */
export function tierListDirectory(file) {
  for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
    if (existsSync(path.join(directory, TIER_LIST))) return directory;
    if (directory === root || directory === path.dirname(directory)) return undefined;
  }
}

/**
 * A test file's own description: `//` lines at the top of the file (after any shebang; blank lines
 * allowed) such as `// test-tier: 1`, `// test-seconds: 4.2`, `// test-claim: …` and
 * `// test-reason: …`. A `//` line indented two or more spaces continues the claim or reason above.
 */
export const TIER_HEADER = /^\/\/\s*test-(tier|seconds|claim|reason):(.*)$/u;
const HEADER_BYTES = 8192;
const headers = new Map();
/**
 * The header of `file` (absolute) as `{ entry: { tier, claim, seconds, reason? }, problems }`, or
 * undefined when its leading comment names no `test-` key. A tier or seconds that is not a number
 * is kept as written, so the check names it; a repeated key is a problem.
 */
export function readTierHeader(file) {
  if (headers.has(file)) return headers.get(file);
  let text = "";
  if (existsSync(file)) {
    const buffer = Buffer.alloc(HEADER_BYTES);
    const descriptor = openSync(file, "r");
    try {
      text = buffer.toString("utf8", 0, readSync(descriptor, buffer, 0, HEADER_BYTES, 0));
    } finally {
      closeSync(descriptor);
    }
  }
  const result = parseTierHeader(text);
  headers.set(file, result);
  return result;
}

/** The header at the top of a test file's `text`, as readTierHeader gives it. */
export function parseTierHeader(text) {
  const values = {};
  const problems = [];
  let last;
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (line === "" || (index === 0 && line.startsWith("#!"))) continue;
    if (!line.startsWith("//")) break;
    const match = TIER_HEADER.exec(line);
    if (match) {
      last = match[1];
      if (last in values) problems.push(`its header gives test-${last} twice`);
      values[last] = match[2].trim();
    } else if ((last === "claim" || last === "reason") && /^\/\/ {2,}\S/u.test(raw.trimStart()))
      values[last] += ` ${line.slice(2).trim()}`;
    else last = undefined;
  }
  const number = (value) => (/^\d+(?:\.\d+)?$/u.test(value ?? "") ? Number(value) : value);
  return Object.keys(values).length === 0
    ? undefined
    : {
        entry: Object.fromEntries(
          [
            ["tier", number(values.tier)],
            ["seconds", number(values.seconds)],
            ["claim", values.claim],
            ["reason", values.reason],
          ].filter(([, value]) => value !== undefined),
        ),
        problems,
      };
}

const SKIPPED = new Set(["node_modules", "dist", "coverage"]);
/** Test files under `directory` whose nearest tier list directory is `directory`, as absolute paths. */
function ownTestFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".") || SKIPPED.has(entry.name)) continue;
      if (existsSync(path.join(full, TIER_LIST))) continue;
      files.push(...ownTestFiles(full));
    } else if (entry.isFile() && TEST_FILE.test(entry.name)) files.push(full);
  }
  return files;
}

const listed = new Map();
/** The entries `directory`'s test-tiers.json lists (none when it has no list), keyed relative to it. */
export function readListedTiers(directory) {
  if (!listed.has(directory)) {
    const list = path.join(directory, TIER_LIST);
    listed.set(directory, existsSync(list) ? JSON.parse(readFileSync(list, "utf8")) : {});
  }
  return listed.get(directory);
}

const lists = new Map();
/**
 * The tier entries of `directory`: its test-tiers.json and the header of each test file under it
 * that no nearer list covers, `{ [path relative to it]: { tier, claim, seconds, reason? } }`. A
 * file both list and header describe (which `pnpm check` refuses) keeps its list entry.
 */
export function readTierList(directory) {
  if (!lists.has(directory)) {
    const entries = {};
    for (const file of ownTestFiles(directory)) {
      const header = readTierHeader(file);
      if (header) entries[path.relative(directory, file).replaceAll("\\", "/")] = header.entry;
    }
    lists.set(directory, Object.assign(entries, readListedTiers(directory)));
  }
  return lists.get(directory);
}

/** The tier entry of `file` (absolute): its list's, else its header's, else undefined. */
export function tierEntry(file) {
  const directory = tierListDirectory(file);
  const listedEntry =
    directory && readListedTiers(directory)[path.relative(directory, file).replaceAll("\\", "/")];
  return listedEntry ?? readTierHeader(file)?.entry;
}

/**
 * The tiers a run selects: CLOCKGROVE_TEST_TIER names one tier, or several separated by commas.
 * Unset, a run selects every tier.
 */
export function selectedTiers(environment = process.env) {
  const value = environment.CLOCKGROVE_TEST_TIER;
  if (value === undefined || value === "") return undefined;
  const tiers = value.split(",").map(Number);
  for (const tier of tiers)
    if (!TIERS.includes(tier))
      throw new Error(`CLOCKGROVE_TEST_TIER=${value}: a tier is one of ${TIERS.join(", ")}`);
  return tiers;
}

/**
 * The listed files a Vitest config rooted at `configRoot` leaves out: those of every list in
 * `directories` (the config's own root by default) whose tier the run does not select, relative to
 * `configRoot`. A run that names test files on its command line leaves out nothing, so one file of
 * any tier still runs on its own.
 */
export function outsideTier(
  configRoot,
  directories = [configRoot],
  { argv = process.argv.slice(2), environment = process.env } = {},
) {
  const tiers = selectedTiers(environment);
  if (!tiers || argv.some((argument) => TEST_FILE.test(argument))) return [];
  return directories.flatMap((directory) =>
    Object.entries(readTierList(directory))
      .filter(([, entry]) => !tiers.includes(entry.tier))
      .map(([file]) => path.relative(configRoot, path.join(directory, file)).replaceAll("\\", "/")),
  );
}

/** Every entry of `directories` (lists and headers) as `[file relative to the checkout, entry]`. */
export function allTierEntries(directories) {
  return directories.flatMap((directory) =>
    Object.entries(readTierList(directory)).map(([file, entry]) => [
      path.relative(root, path.join(directory, file)).replaceAll("\\", "/"),
      entry,
    ]),
  );
}

/** The owner may set a measured limit for one repository-relative test path. */
export function fileBudgetSeconds(file, tier, budgets) {
  return budgets.fileSeconds?.[file] ?? budgets.tierSeconds[tier] ?? budgets.limitSeconds;
}

/**
 * Time limits fail a run on GitHub's runners only, where nothing else competes for the machine
 * (owner decision, 2026-12-13). Elsewhere load sets the wall clock: the per-file budget reports
 * and each Vitest timeout is multiplied by this one factor, which leaves a guard against hangs.
 */
export const OFF_RUNNER_TIMEOUT_FACTOR = 4;

/**
 * On a runner, a run this share over its time limit is reported, not failed: GitHub's processors
 * differ in speed (owner decision, 2026-12-21). The seconds the lists record get no grace.
 */
export const TIME_LIMIT_GRACE = 0.1;

/** Whether a time limit fails the run. `CI` is no signal: local validation sets it too. */
export function timeLimitsFail(environment = process.env) {
  return environment.GITHUB_ACTIONS === "true";
}

/** Whether a file's measured seconds fail it: over its budget and the grace, on a GitHub runner. */
export function overrunFails(seconds, budget, environment = process.env) {
  return timeLimitsFail(environment) && seconds > budget * (1 + TIME_LIMIT_GRACE);
}

/** A timeout in milliseconds: with the grace on a GitHub runner, times the factor elsewhere. */
export function timeLimit(milliseconds, environment = process.env) {
  return Math.round(
    milliseconds * (timeLimitsFail(environment) ? 1 + TIME_LIMIT_GRACE : OFF_RUNNER_TIMEOUT_FACTOR),
  );
}

/**
 * The `vi.setConfig` options that replace the timeouts a Vitest config set (`testTimeout`,
 * `hookTimeout`, `expect.poll.timeout`) with this machine's.
 */
export function configTimeouts(config, environment = process.env) {
  const options = {};
  for (const name of ["testTimeout", "hookTimeout"])
    if (typeof config[name] === "number") options[name] = timeLimit(config[name], environment);
  const poll = config.expect?.poll;
  if (typeof poll?.timeout === "number")
    options.expect = {
      ...config.expect,
      poll: { ...poll, timeout: timeLimit(poll.timeout, environment) },
    };
  return options;
}

const LONG_RUN = /\.long-run\.test\.[cm]?[jt]s$/u;
/**
 * One problem per file over its tier's per-file budget (long runs exempt as a class) and per tier
 * over its total, from the seconds the lists record. `budgets` is scripts/test-file-limit.json.
 */
export function tierBudgetProblems(entries, budgets) {
  const problems = [];
  const totals = new Map();
  for (const [file, { tier, seconds }] of entries) {
    totals.set(tier, (totals.get(tier) ?? 0) + seconds);
    const budget = fileBudgetSeconds(file, tier, budgets);
    if (!LONG_RUN.test(file) && seconds > budget)
      problems.push(`${file}: ${seconds} s, over tier ${tier}'s ${budget} s per file`);
  }
  for (const [tier, total] of Object.entries(budgets.tierTotalSeconds)) {
    const seconds = Math.round((totals.get(Number(tier)) ?? 0) * 10) / 10;
    if (seconds > total) problems.push(`tier ${tier}: ${seconds} s in total, over its ${total} s`);
  }
  return problems;
}

/** The directories holding a tier list: each package, app and template, and tests/. */
export function tierListDirectories() {
  return ["packages", "apps", "templates"]
    .filter((parent) => existsSync(path.join(root, parent)))
    .flatMap((parent) =>
      readdirSync(path.join(root, parent), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(root, parent, entry.name)),
    )
    .concat(path.join(root, "tests"))
    .filter((directory) => existsSync(path.join(directory, TIER_LIST)));
}
