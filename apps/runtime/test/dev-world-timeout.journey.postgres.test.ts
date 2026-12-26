// test-tier: 2
// test-seconds: 15
// test-claim: A dev:world journey killed at timeout leaves no live world processes within ten seconds.
// test-reason: Nightly developer tooling check starts a real disposable cluster and Worker.

import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";

// A zombie has already exited. Only its new parent can reap it.
function running() {
  return execFileSync("ps", ["-eo", "pid=,ppid=,stat=,comm="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => {
      const [pid, parent, state, name] = line.trim().split(/\s+/u);
      return { pid: Number(pid), parent: Number(parent), state, name };
    })
    .filter((row) => !row.state?.startsWith("Z"));
}

it("stops the launcher and its world when the journey worker dies", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "world-timeout-"));
  // Only the worker holds the launcher's pipes. Report its PID without forwarding credentials.
  const worker = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { spawnDevWorld } from "./spawn-dev-world.ts";
    process.stdin.resume().once("end", () => process.exit(1));
    const world = spawnDevWorld(process.env.TMPDIR, []);
    world.stderr.pipe(process.stderr);
    world.stdout.once("data", () => console.log(world.pid));
    world.once("exit", () => process.exit(1));
  `,
    ],
    { cwd: import.meta.dirname, env: { ...process.env, TMPDIR: temporary } },
  );
  let stderr = "";
  worker.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = once(worker, "exit");
  let launcher: number | undefined;
  try {
    launcher = await Promise.race([
      once(worker.stdout, "data").then(([pid]) => Number(pid)),
      exited.then(() => {
        throw new Error(`worker exited before readiness\n${stderr}`);
      }),
    ]);
    // pg_ctl has already exited, so the postmaster is no longer a launcher descendant.
    const cluster = (await readdir(temporary)).find((name) =>
      name.startsWith("clockgrove-postgres-"),
    );
    if (!cluster) throw new Error("missing world cluster");
    const postgres = Number(
      (await readFile(join(temporary, cluster, "data/postmaster.pid"), "utf8")).split("\n")[0],
    );
    const before = running();
    const owned = new Set([launcher, postgres]);
    for (const parent of owned)
      for (const row of before) if (row.parent === parent) owned.add(row.pid);
    expect(before.find((row) => row.pid === launcher)?.parent).toBe(worker.pid);
    expect(before.find((row) => row.pid === postgres)?.name).toBe("postgres");
    expect(before.some((row) => owned.has(row.pid) && row.name === "workerd")).toBe(true);

    worker.kill("SIGKILL");
    expect(await exited).toEqual([null, "SIGKILL"]);
    const deadline = performance.now() + 10_000; // #2431
    // Same polling cadence as the dev:world journey.
    while (running().some((row) => owned.has(row.pid)) && performance.now() < deadline)
      await delay(50);
    expect(running().filter((row) => owned.has(row.pid))).toEqual([]);
    expect(performance.now()).toBeLessThanOrEqual(deadline);
    expect(await readdir(temporary)).toEqual([]);
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    if (launcher && running().some((row) => row.pid === launcher)) {
      process.kill(launcher, "SIGTERM");
      const deadline = performance.now() + 10_000;
      while (running().some((row) => row.pid === launcher) && performance.now() < deadline)
        await delay(50);
    }
    // Never remove a live cluster's files if shutdown itself failed.
    if (!(await readdir(temporary)).length) await rmdir(temporary);
  }
});
