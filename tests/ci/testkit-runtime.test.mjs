import { access } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import setup, {
  abandonSharedRuntime,
  createWorldClock,
  createWorldDatabase,
  runtimeBundleVariable,
  withRuntimeWorld,
} from "../../packages/testkit/src/runtime.mjs";

/** A stand-in for Miniflare that records what the kit asks of it. */
class FakeMiniflare {
  static made = [];
  constructor(options) {
    this.options = [options];
    this.disposed = false;
    this.ready = Promise.resolve(new URL("http://127.0.0.1:1"));
    FakeMiniflare.made.push(this);
  }
  async setOptions(options) {
    this.options.push(options);
  }
  async dispose() {
    this.disposed = true;
  }
}

const options = (storage) => ({ storage });
const world = (operation, settings = {}) =>
  withRuntimeWorld({ Miniflare: FakeMiniflare, options, ...settings }, operation);

afterEach(async () => {
  vi.restoreAllMocks();
  await abandonSharedRuntime();
  FakeMiniflare.made = [];
});

describe("@clockgrove/testkit/runtime", () => {
  it("lends one runtime to successive worlds, each on storage of its own", async () => {
    const storages = [];
    await world(async (first) => {
      storages.push(first.storage);
      expect(first.runtime()).toBe(FakeMiniflare.made[0]);
    });
    await world(async (second) => {
      storages.push(second.storage);
      expect(second.runtime()).toBe(FakeMiniflare.made[0]);
    });
    expect(FakeMiniflare.made).toHaveLength(1);
    const [runtime] = FakeMiniflare.made;
    // Constructed for the first world, reconfigured once for the second.
    expect(runtime.options).toEqual([
      { storage: storages[0], handleStructuredLogs: expect.any(Function) },
      { storage: storages[1], handleStructuredLogs: expect.any(Function) },
    ]);
    expect(storages[0]).not.toBe(storages[1]);
    expect(runtime.disposed).toBe(false);
    // The first world's storage is gone once the runtime has moved off it.
    await expect(access(storages[0])).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("gives an ownRuntime world a runtime of its own, disposed when it ends", async () => {
    await world(async () => undefined);
    let own;
    await world(
      async (started) => {
        own = started.runtime();
      },
      { ownRuntime: true },
    );
    expect(FakeMiniflare.made).toHaveLength(2);
    expect(own).toBe(FakeMiniflare.made[1]);
    expect(own.disposed).toBe(true);
    expect(FakeMiniflare.made[0].disposed).toBe(false);
  });

  it("lends the runtime to one world at a time, in arrival order", async () => {
    const order = [];
    let finish;
    const first = world(async () => {
      order.push("first started");
      await new Promise((resolve) => {
        finish = resolve;
      });
      order.push("first ended");
    });
    const second = world(async () => {
      order.push("second started");
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(["first started"]);
    finish();
    await Promise.all([first, second]);
    expect(order).toEqual(["first started", "first ended", "second started"]);
  });

  it("lets one world at a time run beside the shared runtime, on one of its own", async () => {
    const [end, running] = [Promise.withResolvers(), []];
    const beside = async (own) => {
      running.push(own.runtime());
      await end.promise;
    };
    const worlds = [1, 2, 3].map(() => world(beside, { beside: true }));
    await vi.waitFor(() => expect(running).toHaveLength(2));
    expect(new Set(running).size).toBe(2);
    end.resolve();
    await Promise.all(worlds);
    // The third waited for the shared runtime; the one beside it is gone.
    expect(FakeMiniflare.made.map(({ disposed }) => disposed).sort()).toEqual([false, true]);
  });

  it("abandons a runtime a hung world holds and lends a new one to the next world", async () => {
    let entered;
    const started = new Promise((resolve) => {
      entered = resolve;
    });
    const hung = world(async () => {
      entered();
      await new Promise(() => undefined);
    });
    await started;
    const [held] = FakeMiniflare.made;
    await abandonSharedRuntime();
    expect(held.disposed).toBe(true);
    await world(async (next) => {
      expect(next.runtime()).not.toBe(held);
    });
    expect(FakeMiniflare.made).toHaveLength(2);
    void hung;
  });

  it("gives each world its own clock, which only advances", async () => {
    vi.spyOn(Date, "now").mockReturnValue(10_000);
    const applied = [];
    const clock = createWorldClock(async (offsetMs, shiftMs) => {
      applied.push([offsetMs, shiftMs]);
    });
    await clock.advance(1_000);
    await clock.set(clock.now() + 500);
    expect(clock.offsetMs).toBe(1_500);
    expect(clock.now()).toBe(11_500);
    expect(applied).toEqual([
      [1_000, 1_000],
      [1_500, 500],
    ]);
    await expect(clock.advance(-1)).rejects.toThrow(RangeError);
    expect(createWorldClock(async () => undefined).offsetMs).toBe(0);
  });

  it("copies a world's database from its template and drops the copy", async () => {
    const statements = [];
    const database = createWorldDatabase({
      execute: async (sql) => {
        statements.push(sql);
        return "";
      },
      template: "world_pristine",
      names: ["world_w1", "world_w1_pristine"],
    });
    await database.made;
    await database.drop();
    expect(statements).toEqual([
      'CREATE DATABASE "world_w1" TEMPLATE "world_pristine"',
      'ALTER DATABASE "world_w1" SET jit=off',
      'CREATE DATABASE "world_w1_pristine" TEMPLATE "world_pristine"',
      'ALTER DATABASE "world_w1_pristine" SET jit=off',
      "DROP DATABASE IF EXISTS world_w1 WITH (FORCE)",
      "DROP DATABASE IF EXISTS world_w1_pristine WITH (FORCE)",
    ]);
    expect(() =>
      createWorldDatabase({ execute: async () => "", template: "t", names: ["x; DROP"] }),
    ).toThrow("not a plain database name");
  });

  it("the global setup bundles nothing when the run already has a bundle or no Worker", async () => {
    const project = { config: { provide: { runtimeWorker: { main: "/nowhere/worker.ts" } } } };
    const inherited = JSON.stringify({ output: "/bundle", entry: "worker.js" });
    const before = process.env[runtimeBundleVariable];
    process.env[runtimeBundleVariable] = inherited;
    try {
      expect(await setup(project)).toBeUndefined();
      expect(process.env[runtimeBundleVariable]).toBe(inherited);
    } finally {
      if (before === undefined) delete process.env[runtimeBundleVariable];
      else process.env[runtimeBundleVariable] = before;
    }
    if (before === undefined) {
      expect(await setup({ config: { provide: {} } })).toBeUndefined();
      expect(process.env[runtimeBundleVariable]).toBeUndefined();
    }
  });
});
