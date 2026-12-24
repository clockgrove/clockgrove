// test-tier: 2
// test-seconds: 4
// test-claim: The standalone crowd command checks a four-visitor rotation and contested pickups
//   against PostgreSQL.
// test-reason: Exercises the nightly visitor qualification command with one small rotation.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { ownedSubprocess } from "../../../scripts/lib/subprocess.mjs";

it("runs a four-visitor rotation through the standalone crowd command", async () => {
  const directory = await mkdtemp(join(tmpdir(), "visitor-crowd-"));
  try {
    const result = await ownedSubprocess("pnpm", ["run", "qualify:visitor-crowd", "--smoke"], {
      cwd: resolve(import.meta.dirname, "../../.."),
      env: { ...process.env, CI_EVIDENCE_DIR: directory },
      timeoutMs: 55_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const report = await readFile(join(directory, "visitor-crowd-smoke.json"), "utf8");
    expect(JSON.parse(report)).toMatchObject({
      mode: "smoke",
      curve: [
        { visitors: 1, commands: 3, peakInFlight: 1 },
        { visitors: 4, commands: 38, peakInFlight: 4 },
      ],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
