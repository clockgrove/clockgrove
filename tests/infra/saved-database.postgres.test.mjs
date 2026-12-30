// test-tier: 1
// test-seconds: 4
// test-claim: Saved database recovery stops only the world's surviving PostgreSQL server.
// test-reason: Requires real PID reuse stand-ins and PostgreSQL starts and stops.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  discardUnpublishedWorld,
  needsOwnDatabaseServer,
  psqlQuery,
  startPostgresCluster,
} from "../../scripts/database/lib.mjs";

needsOwnDatabaseServer("restarts a saved server and checks its postmaster PID");

async function savedCluster(onTestFinished) {
  const directory = await mkdtemp(join(tmpdir(), "saved world-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const save = { directory, password: randomUUID(), resume: false };
  const cluster = await startPostgresCluster({ save });
  const file = join(directory, "data", "postmaster.pid");
  const original = await readFile(file, "utf8");
  return {
    cluster,
    file,
    original,
    resume: () => startPostgresCluster({ save: { ...save, resume: true } }),
  };
}

it("leaves a harmless process alone on resume and discard", async ({ onTestFinished }) => {
  const { cluster, file, original, resume } = await savedCluster(onTestFinished);
  await cluster.stop();
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
  const exited = once(child, "exit");
  await once(child, "spawn");
  try {
    const stale = original.replace(/^\d+/u, String(child.pid));
    await writeFile(file, stale);
    const reopened = await resume();
    try {
      // Even another postmaster running the same binary belongs to a different world.
      const other = join(cluster.temporaryRoot, "unpublished");
      await mkdir(join(other, "data"), { recursive: true });
      await writeFile(join(other, "data", "postmaster.pid"), await readFile(file));
      await discardUnpublishedWorld(other);
      expect(await psqlQuery(reopened.tools, reopened.environment, "SELECT 1")).toBe("1\n");
    } finally {
      await reopened.stop();
    }
    await writeFile(file, stale);
    await discardUnpublishedWorld(cluster.temporaryRoot);
    await expect(stat(cluster.temporaryRoot)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    child.stdin.end();
    expect(await exited).toEqual([0, null]);
  }
});

it("stops a surviving server only for its own world before resume", async ({ onTestFinished }) => {
  const { cluster, file, original, resume } = await savedCluster(onTestFinished);
  try {
    // Keep the original server's open log across the launcher's log replacement.
    const previous = join(cluster.temporaryRoot, "previous.log");
    await rename(cluster.logPath, previous);
    const reopened = await resume();
    try {
      expect(await readFile(previous, "utf8")).toContain("database system is shut down");
      expect((await readFile(file, "utf8")).split("\n")[0]).not.toBe(original.split("\n")[0]);
      expect(await psqlQuery(reopened.tools, reopened.environment, "SELECT 1")).toBe("1\n");
    } finally {
      await reopened.stop();
    }
  } finally {
    await cluster.stop();
  }
});

it.runIf(process.platform === "linux")(
  "discards a world when a harmless process denies inspection",
  async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), "unpublished-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "data"));
    // PR_SET_DUMPABLE = 4. Deny procfs inspection without needing a second user.
    const child = spawn("python3", [
      "-c",
      `
import ctypes, sys
if ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) != 0:
    sys.exit(1)
print("ready", flush=True)
sys.stdin.read()
`,
    ]);
    const exited = once(child, "exit");
    try {
      await once(child.stdout, "readable");
      expect(child.stdout.read()?.toString()).toBe("ready\n");
      await writeFile(join(root, "data", "postmaster.pid"), `${child.pid}\n`);
      await discardUnpublishedWorld(root);
      await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      child.stdin.end();
      expect(await exited).toEqual([0, null]);
    }
  },
);
