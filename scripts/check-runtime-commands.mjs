// The runtime test commands. Each scoped command is a root package script that runs a non-empty,
// named set of existing apps/runtime test files, and no file is named twice: not within one script,
// and not by two scripts. `pnpm check` runs this, and the Wave 3 evidence manifest records the result.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const TESTS = "apps/runtime/test";
/** The canonical commands: their bodies are the acceptance gates (development.md). */
const CANONICAL = ["check", "test:runtime"];
/** The runtime commands, canonical first. */
export const COMMANDS = [
  ...CANONICAL,
  "test:runtime:interleaving",
  "test:runtime:alarms",
  "test:runtime:queues",
  "test:runtime:workflows",
  "test:runtime:recovery",
  "verify:runtime-scenario-parity",
];
/** A scoped script: one runtime Vitest config and the test files it runs. */
const SCRIPT =
  /^vitest run --config apps\/runtime\/vitest\.(runtime|long-run)\.config\.ts((?: apps\/runtime\/test\/\S+\.test\.ts)+)$/u;

/**
 * Each command's record and the problems found, given the commands, the root scripts, the runtime
 * test files (repository-relative) and the long-run files that `test:long-run` runs.
 */
export function runtimeCommandProblems(commands, scripts, runtimeFiles, longRunFiles) {
  const problems = [];
  const owner = new Map();
  const records = commands.map((name) => {
    if (scripts[name] === undefined) {
      problems.push(`${name}: no root script`);
      return { command: name, disposition: "missing" };
    }
    if (CANONICAL.includes(name)) return { command: name, disposition: "canonical" };
    const match = SCRIPT.exec(scripts[name]);
    if (match === null) {
      problems.push(`${name}: not a runtime config and a named list of test files`);
      return { command: name, disposition: "missing" };
    }
    const files = match[2].trim().split(" ");
    const allowed = match[1] === "runtime" ? runtimeFiles : longRunFiles;
    for (const file of files) {
      if (!allowed.includes(file)) problems.push(`${name}: ${file} is not a ${match[1]} test`);
      if (owner.has(file)) problems.push(`${name}: ${file} is also run by ${owner.get(file)}`);
      owner.set(file, name);
    }
    return { command: name, disposition: "script", config: match[1], files };
  });
  return { commands: records, problems };
}

async function testFiles(root, directory = TESTS) {
  const found = [];
  for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory()) found.push(...(await testFiles(root, file)));
    else if (file.endsWith(".test.ts")) found.push(file);
  }
  return found.sort();
}

/** The runtime commands as the manifest records them; throws when any has a problem. */
export async function runtimeCommands(root) {
  const { scripts } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const files = await testFiles(root);
  // test:runtime and test:db together run every non-long-run file (apps/runtime/vitest.runtime.config.ts);
  // test:long-run runs every long-run file but the load curves (vitest.long-run.config.ts).
  const longRun = (file) => file.endsWith(".long-run.test.ts");
  const result = runtimeCommandProblems(
    COMMANDS,
    scripts,
    files.filter((file) => !longRun(file)),
    files.filter((file) => longRun(file) && !file.endsWith("/load-curves.long-run.test.ts")),
  );
  assert.deepEqual(result.problems, [], result.problems.join("\n"));
  return result.commands;
}

export async function checkRuntimeCommands(root) {
  // Negative control: a missing command, a file that is not a runtime test and a file two scripts
  // name are each reported.
  const run = (...files) =>
    `vitest run --config apps/runtime/vitest.runtime.config.ts ${files.join(" ")}`;
  const control = runtimeCommandProblems(
    ["a", "b", "c"],
    {
      b: run("apps/runtime/test/x.test.ts"),
      c: run("apps/runtime/test/y.test.ts", "apps/runtime/test/x.test.ts"),
    },
    ["apps/runtime/test/x.test.ts"],
    [],
  ).problems;
  assert.equal(control.length, 3, `runtime commands negative control: ${control.join("; ")}`);
  const commands = await runtimeCommands(root);
  console.log(
    `runtime commands: ${commands.filter((entry) => entry.disposition === "script").length} scripts`,
  );
}
