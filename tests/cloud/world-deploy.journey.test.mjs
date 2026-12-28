// `pnpm world:deploy --plan` through the real CLI plans worlds/fixture with nothing applied; a pin
// to another Clockgrove commit, or a pack the deploy cannot provision, is refused before any build.
// The tests run at once, each its own CLI process, so the refusals overlap the fixture plan.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { root } from "../../scripts/ci/evidence.mjs";
import * as scratch from "./scratch-worlds.mjs";

afterAll(scratch.removeScratchWorlds);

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

it.concurrent("plans a private factory alongside upload keys, bucket and route", async () => {
  const directory = await scratch.scratchWorld(scratch.head);
  const name = scratch.names(scratch.harbour);
  const file = (kind) => path.join(directory, `deploy/environments/production${kind}.json`);
  const config = JSON.parse(await readFile(file(""), "utf8"));
  const route = (model) => ({ model, maxMicrousd: 50_000 });
  config.mediaDesk = {
    parts: ["uploads"],
    budgetMicrousd: 2_000_000,
    uploads: {
      rekognitionRegion: "us-west-2",
      describeModel: "claude-haiku-5-5",
      describePrice: { inputMicrousdPerToken: 1, outputMicrousdPerToken: 5 },
      transcribeModel: "whisper-1",
      transcribeBilling: { kind: "duration", microusdPerMinute: 6000 },
      judgeModel: "anthropic/claude-haiku-5.5",
      judgePriceUsdPerMtok: { input: 1, output: 5 },
    },
  };
  config.mediaFactory = {
    maxInstances: 2,
    paid: {
      allowanceMicrousd: 2_000_000,
      limitMicrousd: 100_000,
      making: {
        painter: route("openai/gpt-image-2.6-sunburst"),
        sound: route("elevenlabs/eleven-text-to-sound-v3"),
        reader: { maxMicrousd: 5_000 },
      },
    },
  };
  config.resources.buckets.mediaDesk = name("media");
  await writeFile(file(""), JSON.stringify(config));
  const desk = [
    "MEDIA_DESK_OWNER_TOKEN",
    "MEDIA_DESK_STORE_ACCESS_KEY_ID",
    "MEDIA_DESK_STORE_SECRET_ACCESS_KEY",
    "MEDIA_DESK_AI_GATEWAY_API_KEY",
    "MEDIA_DESK_AWS_ACCESS_KEY_ID",
    "MEDIA_DESK_AWS_SECRET_ACCESS_KEY",
    "MEDIA_DESK_ANTHROPIC_API_KEY",
    "MEDIA_DESK_OPENAI_API_KEY",
  ];
  const gateway = "VERCEL_AI_GATEWAY_API_KEY";
  const secrets = JSON.parse(await readFile(file(".secrets"), "utf8"));
  secrets.secrets.push({ name: gateway, consumer: "runtime/model-gateway" });
  secrets.secrets.push(...desk.map((secret) => ({ name: secret, consumer: "media-desk" })));
  await writeFile(file(".secrets"), JSON.stringify(secrets));
  // The plan checks the upload and factory secrets are present, as the deploy does; these never leave it.
  for (const secret of [...desk, gateway])
    process.env[secret] ??= `stand-in-${secret.toLowerCase()}`;
  const result = await scratch.planDeploy("--world", directory, "--environment", "production");
  const report = scratch.expectPlanned(result, { environment: "production" });
  expect(report.mediaFactory).toMatchObject({
    className: "MediaFactoryDO",
    maxInstances: 2,
    paid: true,
  });
  expect(report.mediaDesk).toMatchObject({
    url: `https://${scratch.harbour.host}/media-desk`,
    bucket: { name: name("media"), locationHint: "wnam" },
    container: { region: "WNAM" },
  });
  const pending = report.plan.pending.map(({ address }) => address);
  for (const address of [
    'random_bytes.media_desk["world"]',
    'random_bytes.media_desk["desk"]',
    'cloudflare_r2_bucket.artifacts["mediaDesk"]',
  ])
    expect(pending).toContain(address);
  expect(report.zone.resources).toContainEqual({
    address: "cloudflare_workers_route.media_desk[0]",
    name: `${scratch.harbour.host}/media-desk/*`,
  });
  for (const secret of [...desk, gateway])
    expect(result.stdout + result.stderr).not.toContain(process.env[secret]);
}, 600_000);
