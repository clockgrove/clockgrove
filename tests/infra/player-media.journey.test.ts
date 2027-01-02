// test-tier: 0
// test-seconds: 11
// test-claim: Publish a world with private check and creation containers, its own assets and scoped owner, then retire the former service.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { declaredSecrets, readJson } from "../../infra/check-configuration.mjs";
import { worldEnvironmentSchema } from "../../infra/environment-schema.ts";
import { writeAuthoredLighthouse } from "../../packages/simulator/test/fixtures/authored-lighthouse.ts";
import {
  assertProvisionableWorld,
  mediaSearchBindings,
  publishWorker,
  workerVariables,
} from "../../scripts/ci/deploy.mjs";
import { retainRetiredResources, verifyPlan } from "../../scripts/ci/deployment-authority.mjs";
import {
  bindFactory,
  bindPlayerMedia,
  factoryDeployment,
  playerDeployment,
  publishFactoryAssets,
} from "../../scripts/ci/media-factory-deploy.mjs";
import {
  assertContainerAccess,
  needsMediaRetirement,
  retireMediaService,
} from "../../scripts/ci/media-retirement.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const prefix = "clockgrove-clockgrove-test-world--development--";

it("publishes the same variables and asks for the same secrets for a world without player media", async () => {
  const config = worldEnvironmentSchema("clockgrove-test-world").parse(
    await readJson(root, "worlds/fixture/deploy/environments/development.json"),
  );
  const wrangler = await readJson(root, "worlds/fixture/deploy/wrangler/development.json");
  expect(config.playerMedia).toBeUndefined();
  const world = { tenantId: "tenant", worldId: "world" };
  const declarations = { environment: "development", secrets: [{ name: "MEDIA_SEARCH_KEY" }] };
  const env = { MEDIA_SEARCH_KEY: "test" };
  expect(mediaSearchBindings(config, declarations, env, world)).toEqual({ vars: {}, secrets: {} });
  expect(workerVariables(config, { MEDIA_SEARCH: "old" })).not.toHaveProperty("MEDIA_SEARCH");
  expect(workerVariables(config, {}, true).MEDIA_SEARCH).toBe("");
  const url = "https://index.example.org";
  const schema = worldEnvironmentSchema("clockgrove-test-world");
  expect(schema.safeParse({ ...config, mediaSearch: "http://index.example.org" }).success).toBe(
    false,
  );
  const enabled = schema.parse({
    ...config,
    mediaSearch: url,
  });
  expect(declaredSecrets(enabled)).toMatchObject({ MEDIA_SEARCH_KEY: "runtime/media-search" });
  expect(() => mediaSearchBindings(enabled, declarations, {}, world)).toThrow("MEDIA_SEARCH_KEY");
  expect(mediaSearchBindings(enabled, declarations, env, world)).toEqual({
    vars: { MEDIA_SEARCH: JSON.stringify({ url, ...world }) },
    secrets: env,
  });
  expect(workerVariables(config, wrangler.vars, wrangler.keep_vars === true)).toEqual({
    WORLD_REACTIONS_QUEUE_NAME: `${prefix}reactions`,
    COGNITIVE_INDEXING_QUEUE_NAME: `${prefix}indexing`,
    EXTERNAL_EFFECTS_QUEUE_NAME: `${prefix}effects`,
    RUNTIME_ORIGIN: "https://development.runtime.example.org",
    PROVIDER_ENVIRONMENT: "development",
    TRUSTED_ISSUERS: "[]",
    CLIENT_ORIGINS: "[]",
    SAFETY_RULES: "[]",
    DURABLE_OBJECT_LOCATION_HINT: "wnam",
    PERSONAL_DETAILS: "opt-out",
    ALLOW_SWEARING: "false",
    MODERATION_SHADOW_CONFIG: "",
    CRISIS_REFERRAL_CONFIG: "",
    BRING_MEDIA: "",
  });
  expect(workerVariables(config, { MEDIA_DESK: "old" })).not.toHaveProperty("MEDIA_DESK");
  expect(workerVariables(config, { MEDIA_DESK: "old" }, true).MEDIA_DESK).toBe("");
  expect(Object.keys(declaredSecrets(config))).toEqual([
    "CLOUDFLARE_API_TOKEN",
    "NEON_API_KEY",
    "INFRA_STATE_ACCESS_KEY_ID",
    "INFRA_STATE_SECRET_ACCESS_KEY",
    "DATABASE_URL",
    "MIGRATION_DATABASE_URL",
    "SUPPORT_DATABASE_URL",
    "BACKUP_DATABASE_URL",
    "RUNTIME_SIGNING_SECRET",
    "MANAGEMENT_DATABASE_URL",
    "MODEL_PROVIDER_API_KEY",
    "TURNSTILE_SECRET_KEY",
    "CF_ACCESS_CLIENT_SECRET",
    "SENTRY_OTLP_TOKEN",
    "ARTIFACT_KEYRING",
  ]);
});
const JPEG = Buffer.from(
  "\xff\xd8\xff\xe0\0\x10JFIF\0\x01\x01\0\0\x01\0\x01\0\0\xff\xd9",
  "latin1",
);
const slug = "clockgrove-test-world";
const schema = worldEnvironmentSchema(slug);
const fixture = () => readJson(root, "worlds/fixture/deploy/environments/development.json");

it("publishes only the world with separate containers, checks, and authored media", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "player-media-"));
  try {
    await writeAuthoredLighthouse(
      directory,
      {
        "beacon.lamp": {
          kind: "photograph",
          description: "Two moons.",
          assetId: "asset.moons",
          file: "prints/moons.jpg",
        },
      },
      { "prints/moons.jpg": JPEG, "unnamed.jpg": JPEG },
    );
    const pack = await assertProvisionableWorld(directory);
    const providers = {
      judge: { model: "judge", input: 1, output: 2 },
      describe: { model: "describe", inputMicrousdPerToken: 1, outputMicrousdPerToken: 5 },
      transcribe: "deepgram/nova-3",
      billing: { kind: "duration", microusdPerMinute: 6000 },
    };
    const playerMedia = {
      providers,
      limitMicrousd: 10000,
      allowanceMicrousd: 20000,
      rekognitionRegion: "us-west-2",
    };
    const base = await fixture();
    const config = schema.parse({ ...base, playerMedia, mediaFactory: { maxInstances: 2 } });
    expect(schema.safeParse({ ...base, mediaDesk: { parts: ["uploads"] } }).success).toBe(false);
    expect(
      schema.safeParse({ ...base, playerMedia: { ...playerMedia, parts: ["making"] } }).success,
    ).toBe(false);
    const env = {
      PLAYER_MEDIA_OWNER: crypto.randomUUID(),
      ANTHROPIC_API_KEY: crypto.randomUUID(),
      AWS_ACCESS_KEY_ID: crypto.randomUUID(),
      AWS_SECRET_ACCESS_KEY: crypto.randomUUID(),
      VERCEL_AI_GATEWAY_API_KEY: crypto.randomUUID(),
    };
    const declarations = {
      secrets: Object.entries(declaredSecrets(config)).map(([name, consumer]) => ({
        name,
        consumer,
      })),
    };
    for (const name of Object.keys(env)) {
      expect(() =>
        playerDeployment(config, declarations, { ...env, [name]: "" }, pack.world),
      ).toThrow(name);
    }
    expect(() =>
      playerDeployment(config, declarations, { ...env, PLAYER_MEDIA_OWNER: "short" }, pack.world),
    ).toThrow("PLAYER_MEDIA_OWNER");
    const player = playerDeployment(config, declarations, env, pack.world);
    expect(player?.plan).toEqual({
      className: "MediaCheckDO",
      maxInstances: 1,
      instanceType: "standard-1",
    });
    const maker = await factoryDeployment(config, declarations, env);
    const worker = await readJson(root, "worlds/fixture/deploy/wrangler/development.json");
    worker.vars = workerVariables(config, worker.vars);
    const image = "registry.cloudflare.com/account/world-media:content";
    bindFactory(worker, maker, image);
    bindPlayerMedia(worker, player, image);
    const wrangler = path.join(directory, "wrangler.json");
    await writeFile(wrangler, JSON.stringify(worker));
    const calls: string[][] = [];
    const phase = async (_name: string, _bin: string, args: string[]) => {
      calls.push(args);
      if (args[0] === "r2") expect(await readFile(args[5]!)).toEqual(JPEG);
      else {
        const published = await readFile(args[2]!, "utf8");
        expect(published).not.toMatch(/MEDIA_DESK|media-desk/u);
        for (const value of Object.values(env)) expect(published).not.toContain(value);
        const { containers, durable_objects, name, vars } = JSON.parse(published);
        // Cloudflare refuses a container name with the Worker's double dash.
        expect(name).toContain("--");
        for (const container of containers)
          expect(container.name).toMatch(/^[a-z][a-z0-9_]*(-[a-z0-9_]+)*$/u);
        expect(containers).toMatchObject([
          { class_name: "MediaFactoryDO", max_instances: 2, image },
          {
            class_name: "MediaCheckDO",
            max_instances: 1,
            image,
          },
        ]);
        expect(durable_objects.bindings).toContainEqual({
          name: "MEDIA_CHECK_CONTAINERS",
          class_name: "MediaCheckDO",
        });
        expect(JSON.parse(vars.PLAYER_MEDIA)).toEqual({
          providers,
          limitMicrousd: 10000,
          allowanceMicrousd: 20000,
        });
        expect(vars.AWS_REGION).toBe("us-west-2");
        expect(JSON.parse(await readFile(args[5]!, "utf8"))).toEqual({
          ...env,
          PLAYER_MEDIA_OWNER: JSON.stringify({
            tenantId: pack.world.tenantId,
            worldId: pack.world.worldId,
            token: env.PLAYER_MEDIA_OWNER,
          }),
        });
      }
    };
    await publishFactoryAssets(
      maker,
      phase,
      "wrangler",
      config.resources.buckets.assets,
      directory,
      pack.media,
    );
    await publishWorker(phase, "wrangler", wrangler, player!.secrets);
    expect(calls).toEqual([
      [
        "r2",
        "object",
        "put",
        prefix + "assets/media/asset.moons",
        "--file",
        expect.any(String),
        "--content-type",
        "image/jpeg",
        "--remote",
      ],
      ["deploy", "--config", wrangler, "--no-bundle", "--secrets-file", expect.any(String)],
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30000);

const deskWorkerName = "clockgrove-clockgrove-test-world--development--media-desk";
it("retires only the former service after publication", async () => {
  const config = schema.parse(await fixture());
  const addresses = [
    'random_bytes.media_desk["world"]',
    'random_bytes.media_desk["desk"]',
    "cloudflare_workers_route.media_desk[0]",
    'cloudflare_r2_bucket_lifecycle.retention["mediaDesk"]',
    'cloudflare_r2_bucket.artifacts["mediaDesk"]',
  ];
  const inventory = addresses.map((address) => ({ address }));
  const plan = {
    resource_changes: inventory.map((item) => ({ ...item, change: { actions: ["delete"] } })),
  };
  for (const stage of ["provision", "bindings"]) {
    expect(retainRetiredResources(inventory, stage)).toEqual(addresses.map((a) => "-exclude=" + a));
    expect(() => verifyPlan(plan, config, stage, true)).toThrow("destructive");
  }
  expect(retainRetiredResources(inventory, "routing")).toEqual([]);
  verifyPlan(plan, config, "routing", true);
  expect(() =>
    verifyPlan(
      {
        resource_changes: [
          { address: 'cloudflare_r2_bucket.artifacts["assets"]', change: { actions: ["delete"] } },
        ],
      },
      config,
      "routing",
      true,
    ),
  ).toThrow("destructive");
  // A token that may only read Containers lists them, but gets no credential to push an image.
  const token = (push: number) => async (url: string, init?: RequestInit) =>
    new Response("{}", {
      status:
        init?.method === "POST" &&
        url.endsWith("/containers/registries/registry.cloudflare.com/credentials")
          ? push
          : 200,
    });
  await expect(assertContainerAccess(config, "token", token(403))).rejects.toThrow(
    "media needs the permission Account › Containers: Edit",
  );
  await expect(assertContainerAccess(config, "token", token(200))).resolves.toBeUndefined();

  await expect(
    needsMediaRetirement(config, slug, "development", inventory, "token", token(403)),
  ).rejects.toThrow("Containers: Edit");
  expect(
    await needsMediaRetirement(config, slug, "development", inventory, "token", token(200)),
  ).toBe(true);
  expect(await needsMediaRetirement(config, slug, "development", [], "token", token(403))).toBe(
    false,
  );
  const calls: string[] = [];
  const request = async (url: string, init?: RequestInit) => {
    calls.push(
      `${init?.method ?? "GET"} ${new URL(url).pathname.replace(/^.*\/accounts\/[^/]+\//u, "")}`,
    );
    if (url.endsWith("/secrets"))
      return Response.json({ result: [{ name: "MEDIA_DESK_SIGNING_JWK", type: "secret_text" }] });
    const page = new URL(url).searchParams.get("page");
    if (page)
      return Response.json({
        result:
          page === "1"
            ? [{ id: "ns-other", script: "someone-else" }]
            : [{ id: "ns-desk", script: deskWorkerName }],
        result_info: { page: Number(page), per_page: 1, total_count: 2 },
      });
    if (url.endsWith("/containers/applications"))
      return Response.json({
        result: [
          { id: "app-1", name: deskWorkerName, durable_objects: { namespace_id: "ns-desk" } },
          { id: "app-2", name: deskWorkerName, durable_objects: { namespace_id: "ns-other" } },
          { id: "app-3", name: "someone-else" },
        ],
      });
    return new Response("{}", { status: url.includes("workers/services") ? 404 : 200 });
  };
  expect(await retireMediaService(config, slug, "development", "token", request)).toEqual({
    removed: ["the world's MEDIA_DESK_SIGNING_JWK", `container ${deskWorkerName}`],
    left: [`container ${deskWorkerName} (app-2)`],
  });
  expect(calls).toEqual([
    `GET workers/scripts/${config.resources.worker}/secrets`,
    `DELETE workers/scripts/${config.resources.worker}/secrets/MEDIA_DESK_SIGNING_JWK`,
    "GET workers/durable_objects/namespaces",
    "GET workers/durable_objects/namespaces",
    "GET containers/applications",
    "DELETE containers/applications/app-1",
    `DELETE workers/services/${deskWorkerName}`,
  ]);
});
