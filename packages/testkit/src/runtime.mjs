// The bundled Worker of a Vitest run and the worlds tests run on it (issue 723). The run's global
// setup bundles the Worker the project provides as `runtimeWorker` once, with the wrangler its
// entry resolves, and hands the bundle to every test process through `CLOCKGROVE_RUNTIME_BUNDLE`; a
// test reads the bundle and never writes into it. A run with no `runtimeWorker` bundles nothing.
// Each test process keeps one Miniflare runtime across its test files; `withRuntimeWorld` lends it
// to one world at a time, each with its own storage directory and clock.
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { ownedSubprocess } from "../../../scripts/lib/subprocess.mjs";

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
    /** Set inside a world that holds the shared runtime. */
    holding: new AsyncLocalStorage(),
    /** Storage the shared runtime may still run on, removed once it is reconfigured. */
    retired: [],
    root: undefined,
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
 * `storage` names a directory the caller keeps instead, for worlds that continue one another (one
 * test's), and removes with `removeWorldStorage`.
 *
 * The world: `storage`, `clock`, `runtime()` (the started Miniflare, or undefined while stopped),
 * `start()`, `stop()` and `wipe()`, which empties `storage` while the world is stopped. A stopped
 * world's shared runtime keeps running until the next `start` reconfigures it, so its storage is
 * only removed once the runtime has moved on: `wipe` first moves it onto an empty directory.
 */
export async function withRuntimeWorld(
  { Miniflare, options, ownRuntime = false, storage: kept, applyClock = async () => undefined },
  operation,
) {
  const state = shared();
  const borrow = !ownRuntime && state.holding.getStore() === undefined;
  const release = borrow ? await hold(state) : () => undefined;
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
        await mkdir(storage, { recursive: true });
        if (!borrow) {
          current = new Miniflare(options(storage, world));
          return;
        }
        await configure(state, Miniflare, (directory) => options(directory, world), storage);
        current = state.runtime;
      },
      async stop() {
        const previous = current;
        current = undefined;
        if (!borrow) await previous?.dispose();
      },
      async wipe() {
        if (current !== undefined) throw new Error("stop the world before wiping its storage");
        if (borrow && state.on === storage) await park(state);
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
        if (borrow) state.retired.push(storage);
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
    }),
  );
  const bundled = await ownedSubprocess(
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
