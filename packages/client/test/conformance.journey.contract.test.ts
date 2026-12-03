import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { conformanceSuite, runConformance } from "../conformance/run.js";
import { sdkAdapter } from "../conformance/sdk-adapter.js";

const names = conformanceSuite.scenarios.map(({ name }) => name);
const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each(names)("the TypeScript SDK passes %s", async (name) => {
  const adapter = sdkAdapter({ advance: (ms) => vi.advanceTimersByTimeAsync(ms).then(() => {}) });
  const scenarios = conformanceSuite.scenarios.filter((scenario) => scenario.name === name);
  expect(await runConformance(adapter, scenarios)).toEqual([{ name, passed: true }]);
});

it("runs scenarios against an adapter process over NDJSON through the CLI", async () => {
  vi.useRealTimers();
  const only = [
    "out-of-order-patch-buffers-until-contiguous",
    "dropped-socket-reconnects-and-resumes",
    "say-round-trip",
  ];
  const { stdout } = await promisify(execFile)(process.execPath, [
    at("../conformance/cli.mjs"),
    "--only",
    only.join(","),
    "--",
    process.execPath,
    at("../conformance/sdk-stdio.mjs"),
  ]);
  expect(stdout.trim().split("\n")).toEqual([
    ...only.map((name) => `pass ${name}`),
    "3 passed, 0 failed",
  ]);
});
