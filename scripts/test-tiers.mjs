// Test tiers (docs/runbooks/testing.md, "Test tiers"). Every test file is described once, with its
// tier, the one claim it protects, its measured seconds and, above tier 0, why it is not tier 0:
// in a header at the top of the file itself (TIER_HEADER), or, for files listed before headers
// existed (issue 2092), in the test-tiers.json its package may still have, or in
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

const PACKAGE_PARENTS = ["packages", "apps", "templates"];
/** Whether `directory` holds tier entries: it has a tier list, or is a package of `checkout`. */
function holdsTiers(directory, checkout = root) {
  if (existsSync(path.join(directory, TIER_LIST))) return true;
  const parent = path.dirname(directory);
  return (
    path.dirname(parent) === checkout &&
    PACKAGE_PARENTS.includes(path.basename(parent)) &&
    existsSync(path.join(directory, "package.json"))
  );
}

/** The directory `file` (absolute) has its tier entry in: its nearest ancestor that holds tiers. */
export function tierListDirectory(file, checkout = root) {
  for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
    if (holdsTiers(directory, checkout)) return directory;
    if (directory === checkout || directory === path.dirname(directory)) return undefined;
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
  // Scheduling and the per-file budget are independent. A tier 1 test can
  // retain the tighter unit budget when moved out of the merge queue.
  if (values.tier === "1 (30s)") {
    values.tier = "1";
    values.limit = 30;
  }
  return Object.keys(values).length === 0
    ? undefined
    : {
        entry: Object.fromEntries(
          [
            ["tier", number(values.tier)],
            ["seconds", number(values.seconds)],
            ["claim", values.claim],
            ["limit", values.limit],
            ["reason", values.reason],
          ].filter(([, value]) => value !== undefined),
        ),
        problems,
      };
}

const SKIPPED = new Set(["node_modules", "dist", "coverage"]);
/** Test files under `directory` that no nearer directory's tiers cover, as absolute paths. */
function ownTestFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".") || SKIPPED.has(entry.name)) continue;
      if (holdsTiers(full)) continue;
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
 * The tier entries of `directory`: its test-tiers.json, if any, and the header of each test file
 * under it that no nearer directory's tiers cover, `{ [path relative to it]: { tier, claim,
 * seconds, reason? } }`. A file both list and header describe (which `pnpm check` refuses) keeps
 * its list entry.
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
 * The files a Vitest config rooted at `configRoot` leaves out: those with an entry in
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

/**
 * The files of share `index` (from 1) of `count`: each file, longest first, goes to the share with the
 * least time so far, so every share computes the same division and the shares take about as long.
 * `file` is `{ name, seconds }`. For tier 1, pass the absolute directory whose files are split.
 */
export function shareOfFiles(files, { index, count }, tier1Directory) {
  const shares = Array.from({ length: count }, () => ({ seconds: 0, files: [] }));
  if (tier1Directory) {
    const selected = new Set(tier1Share({ index, count }).map((file) => file.name));
    return files.filter((file) =>
      selected.has(path.relative(root, path.join(tier1Directory, file.name)).replaceAll("\\", "/")),
    );
  }
  const fallback = 0;
  const weight = (file) => file.seconds || fallback;
  const order = (a, b) => weight(b) - weight(a) || (a.name < b.name ? -1 : 1);
  for (const file of [...files].sort(order)) {
    const least = shares.reduce((a, b) => (b.seconds < a.seconds ? b : a));
    least.seconds += weight(file);
    least.files.push(file);
  }
  return shares[index - 1].files;
}

/** Deal all integration files together, irrespective of which config runs them. */
export function tier1Share(share) {
  const entries = allTierEntries(tierListDirectories()).filter(([, entry]) => entry.tier === 1);
  const known = entries
    .map(([, entry]) => entry.seconds)
    .filter((s) => s > 0)
    .sort((a, b) => a - b);
  const median = known[Math.floor(known.length / 2)] ?? 1;
  const files = entries.map(([name, entry]) => ({ name, seconds: entry.seconds || median }));
  return share ? shareOfFiles(files, share) : files;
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
export function fileBudgetSeconds(file, entry, budgets) {
  return (
    budgets.fileSeconds?.[file] ??
    entry?.limit ??
    budgets.tierSeconds[entry?.tier] ??
    budgets.limitSeconds
  );
}

/**
 * A time limit guards against a hang and never fails a slow test (owner decision, 2026-12-23): the
 * processor and its load set the wall clock, on GitHub's runners too. Each timeout a Vitest config
 * sets is multiplied by this factor, and a file over its budget is reported.
 */
export const TIMEOUT_FACTOR = 4;

/** A timeout in milliseconds, as a guard against hangs. */
export function timeLimit(milliseconds) {
  return milliseconds * TIMEOUT_FACTOR;
}

/**
 * The `vi.setConfig` options that replace the timeouts a Vitest config set (`testTimeout`,
 * `hookTimeout`, `expect.poll.timeout`) with hang guards. A poll gives up by half its test's time:
 * a poll that outlasts its test loses the assertion message that says what never came.
 */
export function configTimeouts(config) {
  const options = {};
  for (const name of ["testTimeout", "hookTimeout"])
    if (typeof config[name] === "number") options[name] = timeLimit(config[name]);
  const poll = config.expect?.poll;
  if (typeof poll?.timeout === "number")
    options.expect = {
      ...config.expect,
      poll: {
        ...poll,
        timeout: Math.min(timeLimit(poll.timeout), (options.testTimeout ?? Infinity) / 2),
      },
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
  for (const [file, entry] of entries) {
    const { tier, seconds } = entry;
    totals.set(tier, (totals.get(tier) ?? 0) + seconds);
    const budget = fileBudgetSeconds(file, entry, budgets);
    if (!LONG_RUN.test(file) && seconds > budget)
      problems.push(`${file}: ${seconds} s, over tier ${tier}'s ${budget} s per file`);
  }
  for (const [tier, total] of Object.entries(budgets.tierTotalSeconds)) {
    const seconds = Math.round((totals.get(Number(tier)) ?? 0) * 10) / 10;
    if (seconds > total) problems.push(`tier ${tier}: ${seconds} s in total, over its ${total} s`);
  }
  return problems;
}

/** The directories holding tier entries: each package, app and template, and tests/. */
export function tierListDirectories() {
  return PACKAGE_PARENTS.filter((parent) => existsSync(path.join(root, parent)))
    .flatMap((parent) =>
      readdirSync(path.join(root, parent), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(root, parent, entry.name)),
    )
    .concat(path.join(root, "tests"))
    .filter((directory) => holdsTiers(directory));
}
