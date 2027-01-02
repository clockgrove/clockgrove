// The bundled Worker of a Vitest run and the worlds tests run on it (issue 723). The run's global
// setup bundles the Worker the project provides as `runtimeWorker` once, with the wrangler its
// entry resolves, and hands the bundle to every test process through `CLOCKGROVE_RUNTIME_BUNDLE`; a
// test reads the bundle and never writes into it. A run with no `runtimeWorker` bundles nothing.
// Each test process keeps one Miniflare runtime across its test files; `withRuntimeWorld` lends it
// to one world at a time, each with its own storage directory and clock; `createWorldDatabase`
// gives a world its own copy of a database. The module imports only Node built-ins, so a consuming
// app loads it as it is.
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { runtimeLogs } from "../../../scripts/database/test-context.mjs";
import { copyWorldDatabase } from "../../../scripts/database/world-settings.mjs";

export const runtimeBundleVariable = "CLOCKGROVE_RUNTIME_BUNDLE";

// On globalThis, so a test file that re-evaluates this module still finds the process's runtime.
const sharedKey = Symbol.for("@clockgrove/testkit/runtime.shared");

function shared() {
  globalThis[sharedKey] ??= {
    /** The process's Miniflare, created by the first world that borrows it. */
    runtime: undefined,
    /** The storage directory the shared runtime runs on, and its options for another one. */
    on: undefined,
    optionsFor: undefined,
    /** Settles when the last holder in line has returned the runtime. */
    queue: Promise.resolve(),
    /** Holders of the shared runtime and worlds in line for it; whether a world runs beside them. */
    held: 0,
    beside: false,
    /** Set inside a world that holds the shared runtime. */
    holding: new AsyncLocalStorage(),
    /** Storage the shared runtime may still run on, removed once it is reconfigured. */
    retired: [],
    root: undefined,
    /** Grows when the shared runtime is abandoned; a world of an earlier one may not start. */
    generation: 0,
    /** The runtimes of `ownRuntime` and nested worlds, while started. */
    own: new Set(),
  };
  return globalThis[sharedKey];
}

/** Waits for the shared runtime and holds it; returns the release. */
async function hold(state) {
  let release = () => undefined;
  const previous = state.queue;
  state.queue = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  return release;
}

/** Points the shared runtime at `directory`; a runtime that fails to start is dropped. */
async function configure(state, Miniflare, optionsFor, directory) {
  try {
    if (state.runtime === undefined) {
      state.runtime = new Miniflare(optionsFor(directory));
      process.once("beforeExit", () => state.runtime?.dispose());
      await state.runtime.ready;
    } else await state.runtime.setOptions(optionsFor(directory));
  } catch (error) {
    const failed = state.runtime;
    state.runtime = undefined;
    state.on = undefined;
    await failed?.dispose().catch(() => {});
    throw error;
  }
  state.on = directory;
  state.optionsFor = optionsFor;
  // The runtime no longer runs on the directories earlier worlds left.
  await Promise.all(state.retired.splice(0).map((retired) => removeDirectory(retired)));
}

/** Moves the shared runtime, which a caller holds, onto an empty directory. */
async function park(state) {
  if (state.runtime === undefined || state.optionsFor === undefined) return;
  const idle = await mkdtemp(path.join(storageRoot(), "idle-"));
  state.retired.push(idle);
  await configure(state, state.runtime.constructor, state.optionsFor, idle);
}

/** The process's directory for world storage, removed when the process exits. */
function storageRoot() {
  const state = shared();
  if (state.root === undefined) {
    const root = mkdtempSync(path.join(os.tmpdir(), "testkit-runtime-"));
    state.root = root;
    process.once("exit", () => rmSync(root, { recursive: true, force: true }));
  }
  return state.root;
}

/**
 * A world's wall clock: it runs ahead of the platform's time by `offsetMs`, which starts at 0 and
 * only grows. `apply(offsetMs, shiftMs)` hands each advance to the runtime.
 */
export function createWorldClock(apply) {
  let offsetMs = 0;
  const clock = {
    get offsetMs() {
      return offsetMs;
    },
    now: () => Date.now() + offsetMs,
    async advance(ms) {
      if (!(ms >= 0)) throw new RangeError(`the world clock only advances: ${ms} ms`);
      offsetMs += ms;
      await apply(offsetMs, ms);
    },
    set: (at) => clock.advance(at - clock.now()),
  };
  return clock;
}

/**
 * Runs `operation` on a started world: a fresh storage directory, a clock
 * (`createWorldClock(applyClock)`) and a runtime configured by `options(storage, world)`. The world
 * borrows the process's one shared runtime, one world at a time in arrival order, and reconfigures
 * it with `setOptions`; a world nested inside one that holds it, or one asked for with
 * `ownRuntime`, gets a Miniflare of its own, disposed when the world ends.
 *
 * With `beside`, a world that finds the shared runtime held runs beside it on a runtime of its own,
 * one such world at a time in a process; the next waits in line. Tests that run at once ask for it.
 *
 * `storage` names a directory the caller keeps instead, for worlds that continue one another (one
 * test's), and removes with `removeWorldStorage`.
 *
 * The world: `storage`, `clock`, `runtime()` (the started Miniflare, or undefined while stopped),
 * `start()`, `stop()` and `wipe()`, which empties `storage` while the world is stopped. A stopped
 * world's shared runtime keeps running until the next `start` reconfigures it, so its storage is
 * only removed once the runtime has moved on: `wipe` first moves it onto an empty directory.
 */
export async function withRuntimeWorld(
  {
    Miniflare,
    options: makeOptions,
    ownRuntime = false,
    beside = false,
    storage: kept,
    applyClock = async () => undefined,
  },
  operation,
) {
  const state = shared();
  const options = (directory, world) => {
    const config = makeOptions(directory, world);
    return { ...config, ...runtimeLogs(config.handleStructuredLogs) };
  };
  const lent = !ownRuntime && state.holding.getStore() === undefined;
  const aside = lent && beside && state.held > 0 && !state.beside;
  const borrow = lent && !aside;
  const generation = state.generation;
  if (aside) state.beside = true;
  if (borrow) state.held += 1;
  const next = borrow ? await hold(state) : () => undefined;
  const release = () => {
    next();
    if (state.generation !== generation) return;
    if (aside) state.beside = false;
    if (borrow) state.held -= 1;
  };
  const abandoned = () => {
    if (state.generation !== generation)
      throw new Error("the process's runtime was abandoned (abandonSharedRuntime)");
  };
  let storage;
  try {
    storage = kept ?? (await mkdtemp(path.join(storageRoot(), "world-")));
    let current;
    const world = {
      storage,
      clock: createWorldClock(applyClock),
      runtime: () => current,
      async start() {
        if (current !== undefined) throw new Error("the world's runtime is already started");
        abandoned();
        await mkdir(storage, { recursive: true });
        if (!borrow) {
          current = new Miniflare(options(storage, world));
          state.own.add(current);
          return;
        }
        await configure(state, Miniflare, (directory) => options(directory, world), storage);
        current = state.runtime;
      },
      async stop() {
        const previous = current;
        current = undefined;
        if (!borrow && previous !== undefined) {
          state.own.delete(previous);
          await previous.dispose();
        }
      },
      async wipe() {
        if (current !== undefined) throw new Error("stop the world before wiping its storage");
        if (borrow && state.on === storage && state.generation === generation) await park(state);
        await removeDirectory(storage);
      },
    };
    const run = async () => {
      await world.start();
      try {
        return await operation(world);
      } finally {
        await world.stop();
      }
    };
    return borrow ? await state.holding.run(true, run) : await run();
  } finally {
    try {
      if (kept === undefined && storage !== undefined) {
        if (borrow && state.generation === generation) state.retired.push(storage);
        else await removeDirectory(storage);
      }
    } finally {
      release();
    }
  }
}

/**
 * Removes `directory`: storage a caller kept for its worlds (`withRuntimeWorld`'s `storage`), or a
 * directory that holds such storage. The shared runtime runs on the last world's storage until
 * another world borrows it, so it first moves onto an empty directory.
 */
export async function removeWorldStorage(directory) {
  const state = shared();
  const within = (on) => on === directory || on?.startsWith(`${directory}${path.sep}`);
  if (within(state.on)) {
    const release = await hold(state);
    try {
      if (within(state.on)) await park(state);
    } finally {
      release();
    }
  }
  await removeDirectory(directory);
}

/** A path for a world's storage under the process's directory, which is removed when it exits. */
export function worldStoragePath(name) {
  return path.join(storageRoot(), name);
}

/**
 * Removes a world's storage without restarting the shared runtime: storage the runtime still runs
 * on is removed when the next world moves it (a restart that world makes anyway) or when the
 * process exits, not after a move onto an empty directory first, which `removeWorldStorage` makes.
 */
export async function retireWorldStorage(directory) {
  const state = shared();
  if (state.on === directory || state.on?.startsWith(`${directory}${path.sep}`))
    state.retired.push(directory);
  else await removeDirectory(directory);
}

/**
 * Stops every runtime of this process (the shared one and each world's own) and frees the shared
 * runtime's line, for a caller whose worlds overran their deadline and may never return it. A world
 * still running keeps its operation, but its runtime is gone and it cannot start another; the next
 * world borrows a new shared runtime.
 */
export async function abandonSharedRuntime() {
  const state = shared();
  state.generation += 1;
  const runtimes = [state.runtime, ...state.own];
  state.own.clear();
  state.runtime = undefined;
  state.on = undefined;
  state.optionsFor = undefined;
  state.queue = Promise.resolve();
  state.held = 0;
  state.beside = false;
  const retired = state.retired.splice(0);
  await Promise.all(runtimes.map((runtime) => runtime?.dispose().catch(() => {})));
  await Promise.all(retired.map((directory) => removeDirectory(directory)));
}

const databaseName = /^[a-z_][a-z0-9_]*$/u;

/**
 * A world's own PostgreSQL databases: each of `names` created from `template`, at once, by
 * `execute` (a statement on a connection to the server's maintenance database). Returns `made`,
 * which settles when they exist, and `drop()`, which waits for `made` and drops them, closing any
 * connection still open on them.
 */
export function createWorldDatabase({ execute, template, names }) {
  for (const name of [template, ...names])
    if (!databaseName.test(name)) throw new Error(`not a plain database name: ${name}`);
  const made = (async () => {
    for (const name of names) await copyWorldDatabase(execute, name, template);
  })();
  made.catch(() => {});
  return {
    made,
    async drop() {
      await made.catch(() => {});
      for (const name of names) await execute(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    },
  };
}

function removeDirectory(directory) {
  return rm(directory, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * Bundles the Worker at `main` into `<outdir>/bundle` with `wrangler deploy --dry-run`, using the
 * wrangler resolved from `main`'s directory. Returns the bundle's directory and its one script.
 */
export async function bundleWorker({
  name = "worker",
  main,
  compatibilityDate,
  compatibilityFlags = [],
  outdir,
}) {
  const wranglerPackage = createRequire(main).resolve("wrangler/package.json");
  const config = path.join(outdir, "wrangler.json");
  const output = path.join(outdir, "bundle");
  await writeFile(
    config,
    JSON.stringify({
      name,
      main,
      compatibility_date: compatibilityDate,
      compatibility_flags: compatibilityFlags,
      // As the deployed Workers: naming every function as it is made costs a busy owner CPU.
      keep_names: false,
    }),
  );
  const bundled = await run(
    process.execPath,
    [
      path.join(path.dirname(wranglerPackage), "bin/wrangler.js"),
      "deploy",
      "--dry-run",
      "--config",
      config,
      "--outdir",
      output,
    ],
    {
      // Wrangler's own state and metrics stay out of the user's home.
      env: {
        PATH: process.env.PATH,
        HOME: outdir,
        XDG_CONFIG_HOME: outdir,
        WRANGLER_SEND_METRICS: "false",
        CI: "true",
      },
    },
  );
  if (bundled.error !== undefined || bundled.status !== 0)
    throw new Error(
      `bundling ${main} failed (${bundled.error ?? bundled.status}): ${bundled.stderr}`,
    );
  const entries = (await readdir(output)).filter((file) => file.endsWith(".js"));
  if (entries.length !== 1)
    throw new Error(`bundling ${main} made ${entries.length} scripts, not one: ${bundled.stderr}`);
  return { output, entry: entries[0] };
}

/** Runs `command` to its end; resolves with its status (or spawn error) and its stderr's tail. */
function run(command, args, { env }) {
  return new Promise((resolve) => {
    let stderr = "";
    const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-16_384);
    });
    child.on("error", (error) => resolve({ error, stderr }));
    child.on("close", (status) => resolve({ error: undefined, status, stderr }));
  });
}

/** Vitest global setup: one bundle per run; a nested run uses the one it inherits. */
export default async function setup(project) {
  if (process.env[runtimeBundleVariable]) return;
  const worker = project.config.provide?.runtimeWorker;
  if (worker === undefined) return;
  const outdir = await mkdtemp(path.join(os.tmpdir(), "clockgrove-runtime-bundle-"));
  try {
    const { output, entry } = await bundleWorker({ ...worker, outdir });
    process.env[runtimeBundleVariable] = JSON.stringify({ output, entry });
  } catch (error) {
    await rm(outdir, { recursive: true, force: true });
    throw error;
  }
  return async () => {
    delete process.env[runtimeBundleVariable];
    await rm(outdir, { recursive: true, force: true });
  };
}
