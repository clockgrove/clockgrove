import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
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

it("validates recorded wire traffic and interaction structures with the published schema", async () => {
  const { Ajv2020: Ajv } = await import("ajv/dist/2020.js");
  const schema = JSON.parse(
    await readFile(
      new URL("../../../docs/protocols/scene-connection.schema.json", import.meta.url),
      "utf8",
    ),
  );
  const validate = new Ajv({ strictTypes: false }).compile(schema);
  const recorded = JSON.parse(
    await readFile(new URL("./fixtures/scene-messages.json", import.meta.url), "utf8"),
  );
  const visit = (value: unknown): void => {
    if (typeof value === "string" && value.startsWith("{"))
      expect(validate(JSON.parse(value))).toBe(true);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object") Object.values(value).forEach(visit);
  };
  visit(recorded);
  const scenarios = JSON.parse(
    await readFile(new URL("../conformance/scenarios.json", import.meta.url), "utf8"),
  );
  for (const [name, frame] of Object.entries(scenarios.frames))
    expect(validate(JSON.parse(frame as string)), name).toBe(name !== "snapshot-0-protocol-2");
  const scope = { tenantId: "tenant", worldId: "world", timelineId: "timeline", spaceId: "space" };
  const command = {
    type: "change_viewed_space",
    requestId: "request",
    scope,
    targetSpaceId: "next",
  };
  expect(validate(command)).toBe(true);
  expect(validate({ ...command, requestId: 1 })).toBe(false);
  expect(validate({ ...command, unexpected: true })).toBe(false);
});
