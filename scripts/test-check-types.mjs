// test-tier: 2
// test-seconds: 480
// test-claim: Grouped checks cover the standalone programs and invalidate portable state across packages.
// test-reason: Runs the native compiler cold, warm and with defects in a disposable checkout.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, globSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const scratch = mkdtempSync(path.join(tmpdir(), "check-types-"));
let cwd = path.join(scratch, "original");
const tsc = "node_modules/.bin/tsc";
const grouped = "scripts/check-types.mjs";
function run(command, args, expectErrors = false) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (result.error) throw result.error;
  const log = result.stdout + result.stderr;
  assert(expectErrors ? result.status > 0 : result.status === 0, log.slice(0, 2000));
  return log;
}

function files(log) {
  return new Set(
    log
      .trim()
      .split("\n")
      .map((file) => path.relative(cwd, file)),
  );
}

try {
  execFileSync("git", ["clone", "--quiet", "--shared", ".", cwd], {
    env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" },
  });
  for (const dir of globSync(["node_modules", "{apps,packages,templates}/*/node_modules"]))
    cpSync(dir, path.join(cwd, dir), { recursive: true, verbatimSymlinks: true });
  run("node", ["scripts/source-lists.mjs"]);
  const projects = globSync("{apps,packages,templates}/*/tsconfig.json", { cwd }).sort();
  const combined = files(run("node", [grouped, "--listFilesOnly"]));
  const union = new Set();
  for (const config of projects) {
    const standalone = files(run(tsc, ["-p", config, "--listFilesOnly"]));
    assert.deepEqual(standalone.difference(combined), new Set(), config);
    for (const file of standalone) union.add(file);
    console.log(config, standalone.size, "files, none missing");
    if (process.argv.includes("--list"))
      for (const file of [...standalone].sort()) console.log(config, file);
  }
  assert.deepEqual(combined, union);
  console.log(union.size, "distinct files including dependencies");

  const write = (file, text) => writeFileSync(path.join(cwd, file), text);
  const shared = "packages/contracts/src/check-probe.ts";
  write(shared, 'export type Shared = "before";');
  const consumer = "packages/domain/test/check-probe.test.ts";
  write(
    consumer,
    'export const value: import("../../contracts/src/check-probe.js").Shared = "before";',
  );
  run("node", [grouped]);
  const moved = path.join(scratch, "moved");
  renameSync(cwd, moved);
  cwd = moved;
  const warm = run("node", [grouped, "--extendedDiagnostics"]);
  const counts = [...warm.matchAll(/^Instantiations:\s+(\d+)/gmu)].map((match) => Number(match[1]));
  assert(counts.length > 0 && counts.every((n) => n === 0), warm);
  assert.equal(warm.match(/BuildInfo read time:/gu)?.length, counts.length);
  console.log(counts.length, "relocated programs read build info with zero instantiations");

  write(shared, 'export type Shared = "after";');
  const probes = [];
  for (const config of projects) {
    const dir = path.dirname(config);
    const js = ["packages/create-clockgrove", "packages/world-toolchain"].includes(dir);
    const source = dir + "/src/check-source." + (js ? "mjs" : "ts");
    const test = dir + "/test/check-global.test.ts";
    write(source, "MissingSourceType();");
    write(test, "MissingTestType();\ndocument.title;\ndescribe;");
    probes.push({ dir, source, test, js });
  }
  const errors = run("node", [grouped], true);
  assert(errors.includes(consumer + "(1,14): error TS2322"), errors);
  for (const { dir, source, test, js } of probes) {
    const sourceErrors = js ? run(tsc, ["-p", dir + "/tsconfig.node24.json"], true) : errors;
    assert(sourceErrors.includes(source + "(1,1): error TS2304"), sourceErrors);
    assert(errors.includes(test + "(1,1): error TS2304"), errors);
    assert.equal(errors.includes(test + "(2,1): error"), dir !== "templates/game-target", test);
    assert.equal(errors.includes(test + "(3,1): error"), dir === "apps/media-factory", test);
  }
  console.log("Shared type change, source, test and global probes rejected as expected");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
