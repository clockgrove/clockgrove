// test-tier: 0
// test-seconds: 0.2
// test-claim: An opening run pins only elapsed world time in a pack with scheduled rules.

import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  buildWorldPack,
  decodeResource,
  encodeResource,
  validateWorldPack,
  type WorldPackPorts,
} from "../src/index.js";

const ports: WorldPackPorts = {
  canonicalBytes: encodeResource,
  seedProjection: async () => "4e846cb1aa479ebb74187edc9cdef902edb1e58b91097cfe3b0463a7e2b4d180",
  commandCatalog: [{ type: "world.weather.set", version: 2 }],
  async sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
  },
};

it("pins the opening duration and refuses authored outcomes or unreachable times", async () => {
  const root = join(import.meta.dirname, "../../../worlds/fixture");
  const resources = join(root, "resources");
  const manifest = decodeResource(
    readFileSync(join(root, "manifest.json")),
    "manifest.json",
  ) as Record<string, unknown>;
  const source = {
    resources: Object.fromEntries(
      globSync("**/*.json", { cwd: resources }).map((path) => [
        path,
        readFileSync(join(resources, path)),
      ]),
    ),
    dependencyArtifacts: [],
  };
  const withRun = (openingRun: unknown) => ({ ...source, manifest: { ...manifest, openingRun } });
  const hour = withRun({ durationMs: 3600000n });
  expect(await validateWorldPack(hour, ports)).toMatchObject({
    ok: true,
    value: { openingRun: { durationMs: 3600000n } },
  });
  const built = await buildWorldPack(hour, ports);
  const ordinary = await buildWorldPack({ ...source, manifest }, ports);
  if (!built.ok) throw new Error(built.error.message);
  if (!ordinary.ok) throw new Error(ordinary.error.message);
  const original = decodeResource(ordinary.value.bytes.content, "content") as Record<
    string,
    unknown
  >;
  expect(original).not.toHaveProperty("openingRun");
  expect(decodeResource(built.value.bytes.content, "content")).toEqual({
    ...original,
    openingRun: { durationMs: 3600000n },
  });
  expect(built.value.artifact.contentHash).not.toBe(ordinary.value.artifact.contentHash);

  // The fixture starts at 100000 ms, leaving less than a full signed 64-bit duration.
  for (const durationMs of [0n, -1n, 3600000, (1n << 63n) - 1n]) {
    expect(await buildWorldPack(withRun({ durationMs }), ports)).toMatchObject({
      ok: false,
      error: { code: "INVALID_CLOCK_POLICY", path: "manifest.openingRun.durationMs" },
    });
  }
  expect(await buildWorldPack(withRun({ durationMs: 1n, memories: [] }), ports)).toMatchObject({
    ok: false,
    error: { code: "UNKNOWN_FIELD", path: "manifest.openingRun.memories" },
  });
});
