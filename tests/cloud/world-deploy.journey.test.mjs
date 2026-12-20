// `pnpm world:deploy --plan` through the real CLI plans worlds/fixture with nothing applied; a pin
// to another Clockgrove commit, or a pack the deploy cannot provision, is refused before any build.
// The tests run at once, each its own CLI process, so the refusals overlap the fixture plan.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import {
  checkSeedGenesis,
  checkValidateAndBuild,
} from "../../packages/simulator/test/conformance/checks.ts";
import { loadPack } from "../../packages/simulator/test/conformance/pack-source.ts";
import { root } from "../../scripts/ci/evidence.mjs";
import * as scratch from "./scratch-worlds.mjs";

afterAll(scratch.removeScratchWorlds);

it.concurrent("starts from a scratch world pack the SDK validates, builds and seeds as recorded", async () => {
  const pack = await loadPack(await scratch.scratchWorld(scratch.head));
  await checkSeedGenesis(pack, await checkValidateAndBuild(pack));
}, 120_000);

it.concurrent("plans worlds/fixture's staging through the same path", async () => {
  const { id, version } = JSON.parse(
    await readFile(path.join(root, "worlds/fixture/manifest.json"), "utf8"),
  );
  expect(id).toBe("clockgrove.test-world");
  const result = await scratch.planDeploy("--world", "worlds/fixture", "--environment", "staging");
  scratch.expectPlanned(result, {
    world: { id, packVersion: version },
    environment: "staging",
    servedAt: "https://staging.clockgrove.dev",
  });
}, 600_000);

it.concurrent("refuses a pack the deploy cannot provision before building or reaching an account", async () => {
  const spaceless = await scratch.scratchWorld(scratch.head, {
    ...scratch.scratchManifest,
    spaces: [],
  });
  const result = await scratch.planDeploy("--world", spaceless, "--environment", "production");
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("world pack cannot be provisioned;");
  expect(result.stderr).not.toContain("candidate build");
}, 120_000);

it.concurrent("refuses a world pinned to another Clockgrove commit before building", async () => {
  const pin = "0".repeat(40);
  const result = await scratch.planDeploy(
    "--world",
    await scratch.scratchWorld(pin),
    "--environment",
    "production",
  );
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr.trim()).toBe(
    `world:deploy: scratch.harbour pins Clockgrove ${pin} but the checkout is ${scratch.head}; check Clockgrove out at the pinned commit`,
  );
}, 60_000);
