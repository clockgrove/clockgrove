// Turbo's default --affected works at package granularity. Use the same task graph
// as the full run, including check-only transit edges and exact shared paths.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const options = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 };
const turbo = path.resolve("node_modules/.bin/turbo");
const args = ["run", "check", "--cache-dir=.turbo/cache", "--concurrency=4"];

function changes() {
  for (const branch of ["refs/remotes/origin/main", "refs/heads/main"]) {
    const base = spawnSync("git", ["merge-base", branch, "HEAD"], options);
    if (base.status !== 0) continue;
    const paths = (...args) => execFileSync("git", args, options).split("\0").filter(Boolean);
    return new Set([
      ...paths("diff", "--name-only", "-z", "--no-renames", base.stdout.trim(), "--"),
      ...paths("ls-files", "-z", "--others", "--exclude-standard"),
    ]);
  }
}

function selected(changed) {
  if (!changed) return;
  const { globalDependencies } = JSON.parse(readFileSync("turbo.json", "utf8"));
  if (["turbo.json", ...globalDependencies].some((file) => changed.has(file))) return;
  if (!changed.size) return [];
  const summary = JSON.parse(execFileSync(turbo, [...args, "--dry=json"], options));
  const graph = new Map(summary.tasks.map((task) => [task.taskId, task]));
  const affected = new Set();
  function touches(id) {
    if (affected.has(id)) return true;
    const { directory, resolvedTaskDefinition, dependencies } = graph.get(id);
    // The input rule requires exact paths. A deleted file is still in the
    // definition even when it has disappeared from Turbo's expanded inputs.
    if (
      [...changed].some((file) => file.startsWith(directory + "/")) ||
      resolvedTaskDefinition.inputs.some((file) => changed.has(path.posix.join(directory, file))) ||
      dependencies.some(touches)
    ) {
      affected.add(id);
      return true;
    }
    return false;
  }
  return summary.tasks
    .filter((task) => task.task === "check" && touches(task.taskId))
    .map((task) => task.package);
}

const packages = selected(changes());
console.log("Package checks:", packages?.join(", ") ?? "all");
const types = spawnSync(process.execPath, ["scripts/check-types.mjs"], { stdio: "inherit" });
if (types.error) throw types.error;
if (types.status !== 0) process.exit(types.status ?? 1);
if (!packages || packages.length) {
  const filters = packages?.map((name) => "--filter=" + name) ?? [];
  const result = spawnSync(turbo, [...args, ...filters, "--", "--checked-together"], {
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
const { runChecks } = await import("./repository-checks.mjs");
runChecks();
