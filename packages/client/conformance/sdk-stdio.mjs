// The @clockgrove/client SDK as a stdio conformance adapter (one session per process):
//   node packages/client/conformance/cli.mjs -- node packages/client/conformance/sdk-stdio.mjs
// This process owns its globals, so it replaces the SDK's clock with a virtual one that only
// `advance` actions move, and fixes Math.random at 0.5.
import "./typescript-hooks.mjs";

const realSetImmediate = globalThis.setImmediate;
const flush = () => new Promise((resolve) => realSetImmediate(resolve));
let now = 0;
let sequence = 0;
const timers = new Map();
globalThis.setTimeout = (callback, delay = 0, ...args) => {
  const id = ++sequence;
  timers.set(id, { at: now + Math.max(0, Number(delay) || 0), id, run: () => callback(...args) });
  return id;
};
globalThis.clearTimeout = (id) => {
  timers.delete(id);
};
Object.defineProperty(performance, "now", { value: () => now, configurable: true });
Math.random = () => 0.5;

const clock = {
  async advance(ms) {
    const until = now + ms;
    await flush();
    for (;;) {
      const due = [...timers.values()]
        .filter(({ at }) => at <= until)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      timers.delete(due.id);
      now = due.at;
      due.run();
      await flush();
    }
    now = until;
  },
};

const { sdkAdapter } = await import("./sdk-adapter.ts");
const { serveStdio } = await import("./stdio.ts");
await serveStdio(sdkAdapter(clock));
