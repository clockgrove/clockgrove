// Turbo task inputs (issue 626, docs/runbooks/testing.md, "Reused results"): a cached `check` or
// `test` result is reused only when nothing it reads changed. A package's task hashes its own
// files and, through the `transit` task, its workspace dependencies'; every path outside
// `packages/*` and `apps/*` is a global input unless it is documentation no code names; a package
// that reads another package outside its dependencies declares it as an input. Turbo's own hash
// is the negative control: changing a file a test reads must change that test's hash.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const posix = path.posix;
const PACKAGE_TREE = /^(packages|apps)\/[^/]+/u;
// Documentation may stay out of the global inputs, so a docs-only change reuses every result,
// but only while no code names it; anything else outside the package tree is read by some task.
const isDocumentation = (file) => file.startsWith("docs/") || /^[^/]+\.md$/u.test(file);
const CODE = /\.(ts|tsx|mts|cts|mjs|cjs|js|jsx|json|jsonc)$/u;
const CACHED_TASKS = ["check", "test"];
// Root scripts run outside Turbo; this file names documents only to classify them.
const UNSCANNED = new Set(["package.json", "scripts/check-task-inputs.mjs"]);
// Turbo hashes these for every task whatever the configuration says.
const IMPLICIT_GLOBALS = ["package.json", "pnpm-lock.yaml", "turbo.json"];

// The negative control: scene-wire.test.ts reads this document from outside its package.
const CONTROL = {
  task: "@clockgrove/contracts#test",
  reader: "packages/contracts/test/scene-wire.test.ts",
  read: "docs/protocols/realtime-projection.md",
  dependent: "@clockgrove/kernel#test",
  dependency: "packages/contracts/src/index.ts",
  unrelated: "apps/web/src/main.tsx",
};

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
const matches = (file, patterns) => {
  file = undot(file);
  const globs = patterns.map(undot);
  const included = globs.filter((glob) => !glob.startsWith("!"));
  const excluded = globs.filter((glob) => glob.startsWith("!")).map((glob) => glob.slice(1));
  return (
    included.some((glob) => posix.matchesGlob(file, glob)) &&
    !excluded.some((glob) => posix.matchesGlob(file, glob))
  );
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
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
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

const names = (candidate, file) => file === candidate || file.startsWith(`${candidate}/`);

/** The include and exclude globs a package's vitest.config.ts names as string literals. */
function vitestGlobs(text) {
  const source = ts.createSourceFile("vitest.config.ts", text, ts.ScriptTarget.Latest, false);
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

export async function taskInputProblems(root) {
  const config = JSON.parse(await readFile(path.join(root, "turbo.json"), "utf8"));
  const globals = [...IMPLICIT_GLOBALS, ...(config.globalDependencies ?? [])];
  const all = files(root);
  const problems = [];

  const outside = all.filter((file) => !PACKAGE_TREE.test(file));
  const unread = new Set();
  for (const file of outside.filter((file) => !matches(file, globals))) {
    if (isDocumentation(file)) unread.add(file);
    else
      problems.push(`${file}: outside the package tree and not in turbo.json globalDependencies`);
  }

  const packages = new Map();
  for (const manifest of all.filter((file) =>
    /^(packages|apps)\/[^/]+\/package\.json$/u.test(file),
  )) {
    const json = JSON.parse(await readFile(path.join(root, manifest), "utf8"));
    packages.set(posix.dirname(manifest), {
      name: json.name,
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
  const definition = (directory, task) =>
    config.tasks[`${packages.get(directory).name}#${task}`] ?? config.tasks[task];
  // A task's hash covers the files of every package reached through a `transit` it depends on,
  // and `test` inherits its `check`'s.
  const reached = (directory, task) => {
    const covered = new Set(closure(directory));
    for (const dependency of definition(directory, task)?.dependsOn ?? []) {
      const transit = dependency.match(/^(.+)#transit$/u)?.[1];
      if (transit && byName.has(transit))
        for (const each of closure(byName.get(transit))) covered.add(each);
      if (dependency === "check" && task !== "check")
        for (const each of reached(directory, "check")) covered.add(each);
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

  // Files each package's tasks read: its own for `check` (the compiler sees every one), for
  // `test` less the tests its vitest config excludes, and for `test` the test files that config
  // includes from outside the package.
  const owners = new Map();
  for (const directory of packages.keys()) {
    const configFile = `${directory}/vitest.config.ts`;
    const globs = all.includes(configFile)
      ? vitestGlobs(await readFile(path.join(root, configFile), "utf8"))
      : { include: [], exclude: [] };
    const resolve = (glob) => posix.normalize(posix.join(directory, glob));
    for (const file of all) {
      const own = file.startsWith(`${directory}/`);
      const included = !own && globs.include.some((glob) => posix.matchesGlob(file, resolve(glob)));
      const excluded = own && globs.exclude.some((glob) => posix.matchesGlob(file, resolve(glob)));
      const tasks = own ? (excluded ? ["check"] : CACHED_TASKS) : included ? ["test"] : [];
      if (tasks.length)
        owners.set(file, [
          ...(owners.get(file) ?? []),
          ...tasks.map((task) => ({ directory, task })),
        ]);
    }
  }

  const scanned = (file) => CODE.test(file) && !isDocumentation(file) && !UNSCANNED.has(file);
  for (const file of all.filter(scanned)) {
    let text;
    try {
      text = await readFile(path.join(root, file), "utf8");
    } catch {
      continue; // deleted in the working tree
    }
    for (const literal of literals(file, text)) {
      // tsconfig.base.json's paths resolve a workspace import whether or not it is a dependency.
      const imported = byName.get(literal.match(/^@clockgrove\/[a-z0-9-]+(?=\/|$)/u)?.[0]);
      for (const candidate of [...candidates(file, literal), ...(imported ? [imported] : [])]) {
        for (const document of unread)
          if (names(candidate, document))
            problems.push(
              `${file} names ${document}, which is not in turbo.json globalDependencies`,
            );
        const target = candidate.match(PACKAGE_TREE)?.[0];
        if (!target || !packages.has(target)) continue;
        for (const { directory, task } of owners.get(file) ?? []) {
          if (definition(directory, task)?.cache === false) continue;
          if (reached(directory, task).has(target)) continue;
          const globs = [
            ...inputs(directory, task),
            ...(task === "test" ? inputs(directory, "check") : []),
          ];
          if (matches(candidate, globs) || matches(`${candidate}/x`, globs)) continue;
          const { name } = packages.get(directory);
          problems.push(
            `${file} reads ${candidate}: add "${packages.get(target).name}#transit" to the dependsOn of ${name}#check`,
          );
        }
      }
    }
  }
  return [...new Set(problems)];
}

function taskHashes(root) {
  const turbo = createRequire(path.join(root, "package.json")).resolve("turbo/bin/turbo");
  const result = spawnSync(
    process.execPath,
    [turbo, "run", "test", "--dry=json", "--cache-dir=.turbo/cache"],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1" },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
  return new Map(summary.tasks.map((task) => [task.taskId, task.hash]));
}

/** Turbo's task hashes after appending a line to `file`, which is restored whatever happens. */
async function hashesWith(root, file) {
  const absolute = path.join(root, file);
  const original = await readFile(absolute);
  const restore = () => writeFile(absolute, original);
  const onSignal = async (signal) => {
    await restore();
    process.kill(process.pid, signal);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await writeFile(absolute, Buffer.concat([original, Buffer.from("\n")]));
    return taskHashes(root);
  } finally {
    await restore();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

export async function assertTaskHashesFollowInputs(root, unread) {
  const reader = await readFile(path.join(root, CONTROL.reader), "utf8");
  assert(reader.includes(CONTROL.read), `${CONTROL.reader} no longer reads ${CONTROL.read}`);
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
  if (unread) {
    const documentation = await hashesWith(root, unread);
    for (const [task, hash] of before)
      assert.equal(
        documentation.get(task),
        hash,
        `changing ${unread} must not change ${task}'s hash`,
      );
  }
}

export async function checkTaskInputs(root) {
  const problems = await taskInputProblems(root);
  assert.deepEqual(
    problems,
    [],
    `Turbo task inputs (docs/runbooks/testing.md):\n${problems.join("\n")}`,
  );
  const config = JSON.parse(await readFile(path.join(root, "turbo.json"), "utf8"));
  const unread = files(root).find(
    (file) => isDocumentation(file) && !matches(file, config.globalDependencies),
  );
  await assertTaskHashesFollowInputs(root, unread);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const problems = await taskInputProblems(root);
  if (process.argv.includes("--list")) console.log(problems.join("\n"));
  else await checkTaskInputs(root);
}
