// Turbo task inputs (issues 626 and 1141, docs/runbooks/testing.md, "Reused results"): a cached
// `check` or `test` result is reused only when nothing it reads changed. A package's task hashes its
// own files and, through the `transit` task, its workspace dependencies'; a path outside
// `packages/*` and `apps/*` that a task's files name, directly or through a root script they name,
// is a global input or one of that task's inputs, and a path no task reads (a workflow, an agent
// skill, a wave plan) is in no hash; a package that reads another package outside its dependencies
// declares it as an input. Turbo's own hash is the negative control: changing a file a test reads
// must change that test's hash, and changing a file no task reads must change none.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parseSource } from "./boundary-run.mjs";
import "./feature-lists.mjs";
import { compilerSurvey } from "./check-reads.mjs";
import { contents, prove } from "./rule-proofs.mjs";

const posix = path.posix;
const PACKAGE_TREE = /^(packages|apps)\/[^/]+/u;
// Documentation names paths as prose, so it is never scanned for reads.
const isDocumentation = (file) => file.startsWith("docs/") || /^[^/]+\.md$/u.test(file);
const CODE = /\.(ts|tsx|mts|cts|mjs|cjs|js|jsx|json|jsonc)$/u;

const VITEST_CONFIG = /(^|\/)vitest[^/]*\.config\.[a-z]+$/u;
const TEST_FILE = /\.test\.[a-z]+$/u;
// Root scripts run outside Turbo; this file names documents only to classify them.
// `feature-lists.mjs` names directories of packages to write each package's own list: a task that
// loads a list loads its package, whose hash covers the files listed.
const UNSCANNED = new Set([
  "package.json",
  "scripts/check-task-inputs.mjs",
  "scripts/feature-lists.mjs",
]);
// Turbo hashes these for every task whatever the configuration says.
const IMPLICIT_GLOBALS = ["package.json", "pnpm-lock.yaml", "turbo.json"];

// The negative control: scene-wire.test.ts reads this document from outside its package.
const CONTROL = {
  task: "@clockgrove/contracts#test",
  reader: "packages/contracts/test/scene-wire.test.ts",
  read: "docs/protocols/realtime-projection.md",
  dependent: "@clockgrove/kernel#test",
  dependency: "packages/contracts/src/index.ts",
  unrelated: "packages/client/text/main.ts",
};

// The check's own controls (assertReadsAreFollowed): decision-shadow.journey.test.ts imports a root
// script that imports model-gateway; testkit's code, which domain loads, imports application.
const FOLLOWED_READS = [
  {
    task: "@clockgrove/simulator#test",
    drop: [
      "@clockgrove/model-gateway#transit",
      "@clockgrove/runtime#transit",
      "@clockgrove/media-factory#transit",
    ],
    problem:
      "packages/simulator/test/decision-shadow.journey.test.ts -> scripts/decision-shadow-runner.mjs reads packages/model-gateway",
  },
  {
    task: "@clockgrove/domain#test",
    drop: [
      "@clockgrove/application#transit",
      "@clockgrove/runtime#transit",
      "@clockgrove/media-factory#transit",
    ],
    problem: "packages/testkit/src/",
  },
];

function files(root) {
  const result = spawnSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.split("\0").filter(Boolean);
}

// Turbo's globs match dot files, as Node's do not; hide the dots from both sides.
const undot = (value) => value.replace(/(^|\/|!)\./gu, "$1_dot_");
/** `find`, remembering its answer for each argument. */
const remembered = (find) => {
  const known = new Map();
  return (each) => {
    if (!known.has(each)) known.set(each, find(each));
    return known.get(each);
  };
};
const matcher = (patterns) => {
  const globs = patterns.map(undot);
  const included = globs.filter((glob) => !glob.startsWith("!"));
  const excluded = globs.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1));
  return (candidate) => {
    const file = undot(candidate);
    return (
      included.some((glob) => posix.matchesGlob(file, glob)) &&
      !excluded.some((glob) => posix.matchesGlob(file, glob))
    );
  };
};

/** Every string literal of a code file: its values, and the tokens of a JSON `scripts` command. */
function literals(file, text) {
  if (/\.jsonc?$/u.test(file)) {
    const source = ts.parseJsonText(file, text);
    const found = [];
    const visit = (node, inScripts) => {
      if (ts.isStringLiteral(node)) {
        found.push(...(inScripts ? node.text.split(/\s+/u) : [node.text]));
        return;
      }
      if (ts.isPropertyAssignment(node)) {
        const name = ts.isStringLiteral(node.name) ? node.name.text : "";
        visit(node.initializer, inScripts || (file.endsWith("package.json") && name === "scripts"));
        return;
      }
      ts.forEachChild(node, (child) => visit(child, inScripts));
    };
    visit(source, false);
    return found;
  }
  const source = parseSource(file, text, false);
  const found = [];
  const visit = (node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      // A literal with white space is a message, not a path.
      if (!/\s/u.test(node.text)) found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The repository paths a literal can name: relative to its file, its package, or the root. */
function candidates(file, literal) {
  let value = literal.split(/[?#]/u)[0].replace(/^file:\/\//u, "");
  if (value.includes("*")) value = value.slice(0, value.indexOf("*"));
  if (!value || !/[./]/u.test(value) || value.includes("://")) return [];
  const bases = [];
  if (value.startsWith("./") || value.startsWith("../")) bases.push(posix.dirname(file));
  else if (value.startsWith("/")) {
    // `${root}/worlds/...` leaves `/worlds/...` once the substitution is gone.
    bases.push(".");
    value = value.slice(1);
  } else bases.push(".", posix.dirname(file), file.match(PACKAGE_TREE)?.[0] ?? ".");
  return [
    ...new Set(
      bases
        .map((base) => posix.normalize(posix.join(base, value)).replace(/\/$/u, ""))
        .filter((candidate) => candidate !== "." && !candidate.startsWith("..")),
    ),
  ];
}

/** The include and exclude globs a package's vitest.config.ts names as string literals. */
function vitestGlobs(file, text) {
  const source = parseSource(file, text, false);
  const globs = { include: [], exclude: [] };
  const visit = (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text in globs &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const element of node.initializer.elements)
        if (ts.isStringLiteral(element)) globs[node.name.text].push(element.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return globs;
}

/** What the repository's files name and which package each belongs to, whatever turbo.json says. */
async function survey(root) {
  const all = files(root);

  // Every file outside the package tree and each directory above it: what a literal can name there.
  const outside = new Set();
  for (const file of all.filter((each) => !PACKAGE_TREE.test(each)))
    for (let at = file; at !== "."; at = posix.dirname(at)) outside.add(at);

  const packages = new Map();
  for (const manifest of all.filter((file) =>
    /^(packages|apps)\/[^/]+\/package\.json$/u.test(file),
  )) {
    const json = JSON.parse(await readFile(path.join(root, manifest), "utf8"));
    packages.set(posix.dirname(manifest), {
      name: json.name,
      check: json.scripts?.check,
      depends: Object.keys({ ...json.dependencies, ...json.devDependencies }),
    });
  }
  const byName = new Map([...packages].map(([directory, { name }]) => [name, directory]));
  const closure = (directory, seen = new Set()) => {
    if (seen.has(directory)) return seen;
    seen.add(directory);
    for (const name of packages.get(directory).depends)
      if (byName.has(name)) closure(byName.get(name), seen);
    return seen;
  };
  // Test execution includes external suites and omits files excluded by Vitest.
  const owners = new Map();
  for (const directory of packages.keys()) {
    const configFile = `${directory}/vitest.config.ts`;
    const globs = all.includes(configFile)
      ? vitestGlobs(configFile, await readFile(path.join(root, configFile), "utf8"))
      : { include: [], exclude: [] };
    const resolve = (glob) => posix.normalize(posix.join(directory, glob));
    for (const file of all) {
      const own = file.startsWith(`${directory}/`);
      const included = !own && globs.include.some((glob) => posix.matchesGlob(file, resolve(glob)));
      const excluded = own && globs.exclude.some((glob) => posix.matchesGlob(file, resolve(glob)));
      const tasks = own ? (excluded ? [] : ["test"]) : included ? ["test"] : [];
      if (tasks.length)
        owners.set(file, [
          ...(owners.get(file) ?? []),
          ...tasks.map((task) => ({ directory, task })),
        ]);
    }
  }

  const scanned = (file) => CODE.test(file) && !isDocumentation(file) && !UNSCANNED.has(file);
  const allFiles = new Set(all);
  // The repository paths each scanned file names, found once.
  const named = new Map();
  for (const file of all.filter(scanned)) {
    let text;
    try {
      text = readFileSync(path.join(root, file), "utf8");
    } catch {
      continue; // deleted in the working tree
    }
    const found = [];
    for (const literal of literals(file, text)) {
      // tsconfig.base.json's paths resolve a workspace import whether or not it is a dependency.
      const imported = byName.get(literal.match(/^@clockgrove\/[a-z0-9-]+(?=\/|$)/u)?.[0]);
      const group = [...candidates(file, literal), ...(imported ? [imported] : [])];
      if (group.length) found.push(group);
    }
    named.set(file, found);
  }
  // The packages and the paths outside the package tree a file reads: those it names, and those
  // named by every file outside the package tree that it names (a root script it runs or imports),
  // followed to the end. A path outside the tree is keyed by itself after a slash. Only code is
  // followed: a JSON file outside the tree (tsconfig.base.json's paths, a list of test files) names
  // packages as data. A literal that also names a file inside the package tree means that file.
  // Each read keeps the chain of files that leads to it.
  const FOLLOWED = /\.(ts|tsx|mts|cts|mjs|cjs|js|jsx)$/u;
  const RESOLVE = ["", ".ts", ".mts", ".mjs", ".js", ".tsx", "/index.ts", "/index.mjs"];
  const rootFileOf = remembered((candidate) =>
    RESOLVE.map((suffix) => `${candidate}${suffix}`).find(
      (each) => FOLLOWED.test(each) && allFiles.has(each) && named.has(each),
    ),
  );
  const packageReads = new Map();
  const readsOf = (file, seen = new Set()) => {
    if (packageReads.has(file)) return packageReads.get(file);
    if (seen.has(file)) return new Map();
    seen.add(file);
    const reads = new Map();
    for (const group of named.get(file) ?? []) {
      const inTree = group.some(
        (candidate) => PACKAGE_TREE.test(candidate) && allFiles.has(candidate),
      );
      for (const candidate of group) {
        // An installed package is pnpm-lock.yaml's, which every task hashes.
        if (candidate.includes("node_modules/")) continue;
        const target = candidate.match(PACKAGE_TREE)?.[0];
        if (target && packages.has(target)) {
          if (!reads.has(target)) reads.set(target, { candidate, via: [file] });
          continue;
        }
        if (target || inTree) continue;
        // A test file a Vitest config names is run by Vitest, not loaded by the config: it is the
        // `test` task's own file (owners above), so its reads are charged there, not to `check`.
        if (VITEST_CONFIG.test(file) && TEST_FILE.test(candidate)) continue;
        if (outside.has(candidate) && !reads.has(`/${candidate}`))
          reads.set(`/${candidate}`, { candidate, via: [file] });
        const rootFile = rootFileOf(candidate);
        if (!rootFile || rootFile === file) continue;
        for (const [each, read] of readsOf(rootFile, seen))
          if (!reads.has(each)) reads.set(each, { ...read, via: [file, ...read.via] });
      }
    }
    seen.delete(file);
    if (seen.size === 0) packageReads.set(file, reads);
    return reads;
  };
  // A dependent loads a package's code, not its tests: these files' reads are charged to every
  // task that reaches the package, as well as to the package's own tasks.
  const isTest = (directory, file) =>
    /^(test|tests|__tests__)\//u.test(file.slice(directory.length + 1)) ||
    TEST_FILE.test(file) ||
    VITEST_CONFIG.test(file);
  const loaded = new Map(
    [...packages.keys()].map((directory) => [
      directory,
      all.filter((file) => file.startsWith(`${directory}/`) && !isTest(directory, file)),
    ]),
  );

  // This workspace also lives under a shared root used by other packages.
  const template = "templates/game-target";
  const manifest = JSON.parse(await readFile(path.join(root, template, "package.json"), "utf8"));
  packages.set(template, {
    name: manifest.name,
    check: manifest.scripts.check,
    depends: Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }),
  });
  byName.set(manifest.name, template);
  const checks = compilerSurvey(root, readsOf, packages);
  return { packages, byName, closure, owners, readsOf, loaded, checks };
}

export async function taskInputProblems(root, given, surveyed) {
  const config = given ?? JSON.parse(await readFile(path.join(root, "turbo.json"), "utf8"));
  const { packages, byName, closure, owners, readsOf, loaded, checks } =
    surveyed ?? (await survey(root));
  const globals = [...IMPLICIT_GLOBALS, ...(config.globalDependencies ?? [])];
  const problems = [];
  for (const file of config.globalDependencies ?? [])
    if (
      !["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "mise.toml"].includes(file) &&
      ![...checks.values()].every((reads) => reads.has(file))
    )
      problems.push(`Not every check reads global input ${file}`);
  const definition = (directory, task) =>
    config.tasks[`${packages.get(directory).name}#${task}`] ?? config.tasks[task];
  // The closure below assumes each task hashes its own workspace dependencies.
  for (const [id, task] of Object.entries(config.tasks)) {
    if (!/(^|#)test(:long-run)?$/u.test(id)) continue;
    if (!task.dependsOn?.includes("transit")) problems.push(`${id} needs transit`);
  }
  const reached = (directory, task) => {
    const covered = new Set(closure(directory));
    for (const dependency of definition(directory, task)?.dependsOn ?? []) {
      const transit = dependency.match(/^(.+)#transit$/u)?.[1];
      if (transit && byName.has(transit))
        for (const each of closure(byName.get(transit))) covered.add(each);
    }
    return covered;
  };
  const inputs = (directory, task) =>
    (definition(directory, task).inputs ?? ["$TURBO_DEFAULT$"]).map((glob) => {
      const negated = glob.startsWith("!");
      const body = negated ? glob.slice(1) : glob;
      if (body === "$TURBO_DEFAULT$") return `${directory}/**`;
      const resolved = body.startsWith("$TURBO_ROOT$/")
        ? body.slice("$TURBO_ROOT$/".length)
        : posix.normalize(posix.join(directory, body));
      return negated ? `!${resolved}` : resolved;
    });

  const globalInput = remembered(matcher(globals));
  for (const [directory, reads] of checks) {
    const id = packages.get(directory).name + "#check";
    const covered = reached(directory, "check");
    const expected = new Set();
    for (const file of reads) {
      if (file.startsWith(directory + "/") || globalInput(file)) continue;
      const pkg = file.match(PACKAGE_TREE)?.[0];
      if (pkg) {
        if (!covered.has(pkg)) problems.push(`${id} reads ${file}: add ${pkg} transit`);
      } else expected.add(file);
    }
    const declared = inputs(directory, "check");
    for (const file of expected)
      if (!declared.includes(file)) problems.push(`${id} reads ${file}: missing input`);
    for (const file of declared)
      if (file !== directory + "/**" && !expected.has(file))
        problems.push(`${id} never reads ${file}: remove input`);
    if (
      !declared.includes(directory + "/**") ||
      !definition(directory, "check").dependsOn.includes("transit")
    )
      problems.push(`${id} needs default inputs and transit`);
  }
  const tasks = new Map();
  for (const [file, owned] of owners)
    for (const { directory, task } of owned) {
      const key = `${directory}#${task}`;
      if (!tasks.has(key)) tasks.set(key, { directory, task, files: [] });
      tasks.get(key).files.push(file);
    }
  for (const { directory, task, files: own } of tasks.values()) {
    if (definition(directory, task)?.cache === false) continue;
    const covered = reached(directory, task);
    const globs = inputs(directory, task);
    const hashed = [...globals, ...globs];
    const input = matcher(globs);
    const hash = matcher(hashed);
    const isInput = remembered((candidate) => input(candidate) || input(`${candidate}/x`));
    const isHashed = remembered((candidate) => hash(candidate) || hash(`${candidate}/x`));
    const { name } = packages.get(directory);
    const readers = [
      ...own.map((file) => ({ file, through: "" })),
      ...[...covered]
        .filter((each) => each !== directory)
        .flatMap((each) =>
          loaded.get(each).map((file) => ({
            file,
            through: ` (${packages.get(each).name}, which ${name}#${task} loads)`,
          })),
        ),
    ];
    for (const { file, through } of readers)
      for (const [target, { candidate, via }] of readsOf(file)) {
        if (target.startsWith("/")) {
          if (!isHashed(candidate))
            problems.push(
              `${via.join(" -> ")}${through} reads ${candidate}: add it to the inputs of ${name}#${task}`,
            );
          continue;
        }
        if (covered.has(target)) continue;
        if (isInput(candidate)) continue;
        problems.push(
          `${via.join(" -> ")}${through} reads ${candidate}: add "${packages.get(target).name}#transit" to the dependsOn of ${name}#${task}`,
        );
      }
  }
  return [...new Set(problems)];
}

function taskHashes(root) {
  const turbo = createRequire(import.meta.url).resolve("turbo/bin/turbo");
  const result = spawnSync(
    process.execPath,
    [turbo, "run", "check", "test", "test:long-run", "--dry=json", "--cache-dir=.turbo/cache"],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      // These serial dry runs spend more CPU scheduling large thread pools than hashing.
      env: {
        ...process.env,
        RAYON_NUM_THREADS: "2",
        TOKIO_WORKER_THREADS: "2",
        TURBO_TELEMETRY_DISABLED: "1",
        DO_NOT_TRACK: "1",
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
  for (const task of summary.tasks) {
    if (task.task === "test" || task.task === "test:long-run")
      assert(
        !task.dependencies.some((id) => id.endsWith("#check")),
        `${task.taskId} must run without check`,
      );
  }
  return new Map(summary.tasks.map((task) => [task.taskId, task.hash]));
}

/** Turbo's task hashes after appending a line to `file`, which is restored whatever happens. */
async function hashesWith(root, file) {
  const absolute = path.join(root, file);
  const original = await readFile(absolute);
  try {
    await writeFile(absolute, Buffer.concat([original, Buffer.from("\n")]));
    return taskHashes(root);
  } finally {
    await writeFile(absolute, original);
  }
}

export async function assertTaskHashesFollowInputs(root, unread = []) {
  const reader = await readFile(path.join(root, CONTROL.reader), "utf8");
  assert(reader.includes(CONTROL.read), `${CONTROL.reader} no longer reads ${CONTROL.read}`);
  // Other rules read the checkout concurrently. Probe a private copy including local edits
  // and new files, keeping Git's view of tracked paths for Turbo's default inputs.
  const copy = mkdtempSync(path.join(tmpdir(), "task-inputs-"));
  try {
    execFileSync("git", ["clone", "--quiet", "--shared", "--no-checkout", root, copy]);
    execFileSync("git", ["read-tree", "HEAD"], { cwd: copy });
    const directories = new Set();
    for (const file of files(root)) {
      const source = path.join(root, file);
      if (!statSync(source, { throwIfNoEntry: false })?.isFile()) continue;
      const target = path.join(copy, file);
      const parent = path.dirname(target);
      if (!directories.has(parent)) {
        mkdirSync(parent, { recursive: true });
        directories.add(parent);
      }
      copyFileSync(source, target);
    }
    await probeHashes(copy, unread);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

async function probeHashes(root, unread) {
  const before = taskHashes(root);
  const after = await hashesWith(root, CONTROL.read);
  assert.notEqual(
    after.get(CONTROL.task),
    before.get(CONTROL.task),
    `changing ${CONTROL.read}, which ${CONTROL.reader} reads, must change ${CONTROL.task}'s hash`,
  );
  const dependency = await hashesWith(root, CONTROL.dependency);
  assert.notEqual(
    dependency.get(CONTROL.dependent),
    before.get(CONTROL.dependent),
    `changing ${CONTROL.dependency} must change the hash of ${CONTROL.dependent}, which depends on it`,
  );
  const unrelated = await hashesWith(root, CONTROL.unrelated);
  assert.equal(
    unrelated.get(CONTROL.task),
    before.get(CONTROL.task),
    `changing ${CONTROL.unrelated} must not change ${CONTROL.task}'s hash`,
  );
  for (const file of unread) {
    const changed = await hashesWith(root, file);
    for (const [task, hash] of before)
      assert.equal(changed.get(task), hash, `changing ${file} must not change ${task}'s hash`);
  }
}

/** Files outside the package tree that no global input and no task's inputs name. */
function unhashed(root, config) {
  const globs = [...IMPLICIT_GLOBALS, ...(config.globalDependencies ?? [])];
  for (const [name, task] of Object.entries(config.tasks))
    for (const glob of task.inputs ?? [])
      if (!glob.startsWith("!") && glob !== "$TURBO_DEFAULT$")
        globs.push(
          name.startsWith("//#") ? glob : glob.replace(/^\$TURBO_ROOT\$\/|^\.\.\/\.\.\//u, ""),
        );
  const matches = matcher(globs);
  return files(root).filter((file) => !PACKAGE_TREE.test(file) && !matches(file));
}

/**
 * The check's own controls: without a declaration, a read made through a root script a task runs,
 * or through the code of a package it depends on, must be refused.
 */
async function assertReadsAreFollowed(root, config, surveyed) {
  const changed = structuredClone(config);
  const task = "@clockgrove/kernel#check";
  const read = "examples/world-packs/garden-rain-shelter.json";
  const unused = "scripts/check-task-inputs.mjs";
  const inputs = changed.tasks[task].inputs;
  assert(inputs.includes(`$TURBO_ROOT$/${read}`));
  inputs.splice(inputs.indexOf(`$TURBO_ROOT$/${read}`), 1, `$TURBO_ROOT$/${unused}`);
  const problems = await taskInputProblems(root, changed, surveyed);
  assert(problems.includes(`${task} reads ${read}: missing input`));
  assert(problems.includes(`${task} never reads ${unused}: remove input`));
  for (const control of FOLLOWED_READS) {
    const changed = structuredClone(config);
    const task = changed.tasks[control.task];
    task.dependsOn = task.dependsOn.filter((each) => !control.drop.includes(each));
    const problems = await taskInputProblems(root, changed, surveyed);
    assert(
      problems.some((problem) => problem.startsWith(control.problem)),
      `without ${control.drop.join(", ")} on ${control.task}, the check must refuse "${control.problem}…"`,
    );
  }
}

export async function checkTaskInputs(root) {
  const surveyed = await survey(root);
  const problems = await taskInputProblems(root, undefined, surveyed);
  assert.deepEqual(
    problems,
    [],
    `Turbo task inputs (docs/runbooks/testing.md):\n${problems.join("\n")}`,
  );
  const config = JSON.parse(await readFile(path.join(root, "turbo.json"), "utf8"));
  const tools = contents([
    "scripts/check-reads.mjs",
    "scripts/feature-lists.mjs",
    "scripts/check-package.mjs",
    "pnpm-workspace.yaml",
    "turbo.json",
  ]);
  const manifests = contents(
    [...surveyed.packages.keys()].map((directory) => directory + "/package.json"),
  );
  // The controls depend on these read chains and the declaration graph.
  // Keep the actual survey above unconditional, even on a proof hit.
  const reader = "packages/simulator/test/decision-shadow.journey.test.ts";
  const testkit = surveyed.loaded
    .get("packages/testkit")
    .filter((file) => file.startsWith("packages/testkit/src/"));
  await prove(
    import.meta.url,
    "reads",
    [
      tools,
      manifests,
      contents([
        "packages/kernel/test/weather-needs.scenario.ts",
        "examples/world-packs/garden-rain-shelter.json",
        reader,
        "scripts/decision-shadow-runner.mjs",
        ...testkit,
      ]),
      [...surveyed.checks.get("packages/kernel")].filter((file) => !file.startsWith("packages/")),
      surveyed.owners.get(reader),
      [...surveyed.readsOf(reader)],
      testkit.map((file) => [...surveyed.readsOf(file)]),
    ],
    () => assertReadsAreFollowed(root, config, surveyed),
  );
  const unread = unhashed(root, config);
  const controls = ["docs/runbooks/testing.md", ".github/workflows/cave-playtest.yml"];
  for (const file of controls)
    assert(unread.includes(file), file + " must be outside the task inputs");
  await prove(
    import.meta.url,
    "hashes",
    [
      tools,
      manifests,
      contents([CONTROL.reader, CONTROL.read, CONTROL.dependency, CONTROL.unrelated, ...controls]),
    ],
    () => assertTaskHashesFollowInputs(root, controls),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  if (process.argv.includes("--list")) console.log((await taskInputProblems(root)).join("\n"));
  else await checkTaskInputs(root);
}
