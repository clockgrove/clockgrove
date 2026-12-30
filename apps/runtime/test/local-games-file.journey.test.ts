// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: A local world opens the private games file while another process is writing it, by waiting for that write
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it } from "vitest";
import { openGameStore } from "../local/private-game-store.js";

/** Holds the file's write lock from another thread, telling `locked` when it has it, then lets go. */
const WRITER = `
  const { workerData: { file, locked } } = require("node:worker_threads");
  const db = new (require("node:sqlite").DatabaseSync)(file);
  db.exec("BEGIN EXCLUSIVE");
  Atomics.store(locked, 0, 1);
  Atomics.notify(locked, 0);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  db.exec("COMMIT");
  db.close();
`;

it("waits for another process's write instead of failing to open", async () => {
  const directory = await mkdtemp(join(tmpdir(), "clockgrove-games-file-"));
  const locked = new Int32Array(new SharedArrayBuffer(4));
  try {
    openGameStore(directory, Date.now).close();
    const writer = new Worker(WRITER, {
      eval: true,
      workerData: { file: join(directory, "games.sqlite"), locked },
    });
    const ended = new Promise((resolve, reject) => {
      writer.on("exit", resolve);
      writer.on("error", reject);
    });
    Atomics.wait(locked, 0, 0, 10_000);
    expect(() => openGameStore(directory, Date.now).close()).not.toThrow();
    expect(await ended).toBe(0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
