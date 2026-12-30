// test-tier: 1
// test-seconds: 35
// test-claim: Local living players resume together after shutdown and an interrupted act, isolated from edits and ephemeral play. Offline clearing preserves shared play alone. An offline clear keeps the shared save and rejects old guests.
// test-reason: Crosses CLI process lifetimes, real Worker guest credentials and PostgreSQL crash recovery.
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import pg from "pg";
import { expect, it, vi } from "vitest";
import { hummingCaveSource } from "../../../packages/simulator/test/fixtures/humming-cave.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { discoverPostgresTools, run } from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker } from "../local/world.js";
import { eventClient } from "./guest-shared-world.js";

it("resumes private play at the last committed act", async ({ onTestFinished }) => {
  const home = await mkdtemp(join(tmpdir(), "local-save-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const pack = join(home, "pack");
  const source = await hummingCaveSource();
  await writePack(pack, source);
  const worker = await bundleLocalWorker(home);
  async function launch(...flags: string[]) {
    const child = spawn(
      process.execPath,
      ["scripts/dev-world.mjs", "--pack", pack, "--port", "0", ...flags],
      {
        cwd: resolve(import.meta.dirname, "../../.."),
        env: {
          ...process.env,
          CLOCKGROVE_TEST_LOCAL_WORKER: worker,
          CLOCKGROVE_TYPESCRIPT_CACHE: process.env.CLOCKGROVE_TYPESCRIPT_CACHE ?? home,
          XDG_STATE_HOME: home,
          TMPDIR: home,
          CLOCKGROVE_TEST_STOP_ON_EOF: "1",
          VERCEL_AI_GATEWAY_API_KEY: "",
        },
      },
    );
    const exited = once(child, "exit");
    const { client } = eventClient("guest");
    async function stop() {
      await client.close();
      child.stdin.end();
      return (await exited)[0];
    }
    onTestFinished(async () => {
      if (child.exitCode === null) await stop();
    });
    let logs = "";
    child.stderr.on("data", (chunk) => {
      logs += chunk;
    });
    const lines = createInterface({ input: child.stdout });
    const line = await lines[Symbol.asyncIterator]().next();
    if (line.done) {
      await exited;
      throw new Error(logs);
    }
    const { origin, saveDirectory } = JSON.parse(line.value);
    await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", origin)));
    async function play(name: string, args: Record<string, unknown> = {}) {
      const result = await client.callTool({ name, arguments: args });
      const { text } = (result.content as { text: string }[])[0]!;
      return JSON.parse(text);
    }
    return { play, stop, saveDirectory };
  }
  // Die after taking the lock and creating the initdb password file, before publish().
  await run(process.execPath, [
    "--input-type=module",
    "-e",
    `
    import { openLocalSave } from "${new URL("../local/local-save.ts", import.meta.url)}";
    import { writeFile } from "node:fs/promises";
    process.env.XDG_STATE_HOME = process.argv[1];
    const save = await openLocalSave(process.argv[2], "unfinished", {});
    await writeFile(save.root + "/admin-password", "unfinished");
  `,
    home,
    pack,
  ]);
  const first = await launch();
  const directory = first.saveDirectory;
  expect(directory).toMatch(new RegExp("^" + join(home, "clockgrove", "worlds") + "/"));
  const { token, invitation } = await first.play("play_start");
  const friend = await first.play("play_join", { invitation });
  const move = (exit: string) => ({ token, action: { kind: "go", exit } });
  expect((await first.play("play_act", move("mouth"))).outcome.status).toBe("committed");
  const recap = await first.play("play_recap", { token });
  expect(recap.look.place.id).toBe("cave.mouth");
  expect(recap.time.moves).toBe("play");
  expect(await first.stop()).toBe(0);

  const original = structuredClone(source);
  source.manifest.version = "9.0.0";
  await writePack(pack, await editVisitorPolicy(source, (policy) => policy));
  await expect(launch()).rejects.toThrow("Pack changed");
  const fresh = await launch("--ephemeral");
  expect(fresh.saveDirectory).toBeUndefined();
  expect((await fresh.play("play_start")).look.place.id).toBe("cave.hut");
  expect(await fresh.stop()).toBe(0);
  await writePack(pack, original);
  const script = join(home, "rulings.json");
  await writeFile(script, "{}");
  const second = await launch("--referee-script", script);
  expect(second.saveDirectory).toBe(directory);
  expect(await second.play("play_recap", { token })).toEqual(recap);
  expect((await second.play("play_look", { token: friend.token })).look.place.id).toBe("cave.hut");

  // Hold the journal write until the database is stopped. This rules out an idle restart
  // passing as interruption, and leaves PostgreSQL to recover the unfinished transaction.
  const data = join(directory, "world", "data");
  const { password } = JSON.parse(await readFile(join(directory, "save.json"), "utf8"));
  async function sessionDatabase() {
    const port = Number((await readFile(join(data, "postmaster.pid"), "utf8")).split("\n")[3]);
    const db = new pg.Client({
      host: "127.0.0.1",
      user: "clockgrove_admin",
      database: "clockgrove",
      password,
      port,
    });
    await db.connect();
    return db;
  }
  const budget = "SELECT enabled, limit_microusd, spent_microusd FROM clockgrove.referee_budgets";
  const allowance = [{ enabled: true, limit_microusd: "1000000", spent_microusd: "0" }];
  const db = await sessionDatabase();
  db.on("error", () => {});
  try {
    expect((await db.query(budget)).rows).toEqual(allowance);
    await db.query("UPDATE clockgrove.referee_budgets SET spent_microusd=limit_microusd");
    await db.query("BEGIN; LOCK TABLE clockgrove.journal_events IN SHARE MODE");
    const pending = second.play("play_act", move("hut")).catch(() => undefined);
    await vi.waitFor(
      async () => {
        const { rows } = await db.query(
          "SELECT 1 FROM pg_locks WHERE relation='clockgrove.journal_events'::regclass AND NOT granted",
        );
        expect(rows.length).toBeGreaterThan(0);
      },
      { timeout: 5000 },
    );
    const tools = await discoverPostgresTools();
    await run(tools.pg_ctl, ["--pgdata", data, "--mode=immediate", "--wait", "stop"]);
    await pending;
  } finally {
    await db.end();
  }
  await second.stop();
  const third = await launch("--referee-script", script);
  const resumed = await sessionDatabase();
  try {
    expect((await resumed.query(budget)).rows).toEqual(allowance);
  } finally {
    await resumed.end();
  }
  expect(await third.play("play_recap", { token })).toEqual(recap);
  expect((await third.play("play_act", move("hut"))).outcome.status).toBe("committed");
  const clear = () =>
    promisify(execFile)(
      process.execPath,
      ["scripts/dev-world.mjs", "clear-private", "--pack", pack],
      {
        cwd: resolve(import.meta.dirname, "../../.."),
        env: { ...process.env, XDG_STATE_HOME: home, TMPDIR: home },
      },
    );
  await expect(clear()).rejects.toThrow("already running");
  expect((await third.play("play_look", { token })).look.place.id).toBe("cave.hut");
  const { pass } = await third.play("make_pass", { token });
  expect(pass).toBeTruthy();
  expect((await third.play("play_start")).token).toBeTruthy();
  const visitor = await third.play("play_join");
  const sharedPass = await third.play("make_pass", { token: visitor.token });
  expect(sharedPass.pass).toBeTruthy();
  const before = await sessionDatabase();
  const shared = `SELECT t.created_at AS town, w.world_id, w.created_at FROM clockgrove.tenants t
    JOIN clockgrove.worlds w USING(tenant_id)
    LEFT JOIN clockgrove_birth.kept_worlds k USING(tenant_id,world_id)
    WHERE k.world_id IS NULL`;
  const originalTown = await before.query(shared).finally(() => before.end());
  expect(originalTown.rows).toHaveLength(1);
  expect(await third.stop()).toBe(0);
  const { stdout } = await clear();
  expect(stdout).toContain("Clearing 2 private worlds and their guest tokens and passes");
  expect(stdout).toContain(directory);
  const fourth = await launch();
  const after = await sessionDatabase();
  try {
    expect((await after.query(shared)).rows).toEqual(originalTown.rows);
    expect((await after.query("SELECT count(*) FROM clockgrove_birth.kept_worlds")).rows).toEqual([
      { count: "0" },
    ]);
  } finally {
    await after.end();
  }
  expect((await fourth.play("play_look", { token: visitor.token })).look.place.id).toBe("cave.hut");
  expect((await fourth.play("use_pass", { pass: sharedPass.pass })).token).toBeTruthy();
  for (const old of [token, friend.token])
    expect((await fourth.play("play_join", { token: old })).error).toBe("invalid-token");
  expect((await fourth.play("use_pass", { pass })).error).toBe("pass-refused");
  expect((await fourth.play("play_start")).look.place.id).toBe("cave.hut");
  expect(await fourth.stop()).toBe(0);
});
