import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { playerMediaSecrets } from "../../infra/environment-schema.ts";
import { pictureSettings } from "../../infra/media-factory.ts";

function factoryContainer(class_name, max_instances) {
  return {
    class_name,
    max_instances,
    // A phone photograph can need the full 4 GiB during decoding.
    instance_type: "standard-1",
  };
}

// Wrangler would name the container after the Worker, whose `--` between world and environment
// Cloudflare refuses in a container's name ("has two consecutive dashes"). `_` keeps the pair of
// world and environment as unique as it is in the Worker's name.
function bindContainer(wrangler, container, image) {
  wrangler.version_metadata ??= { binding: "QUALIFICATION_VERSION" };
  assert(image, "Media container needs a published image");
  const name = `${wrangler.name}-${container.class_name}`.toLowerCase().replaceAll("--", "_");
  wrangler.containers = [...(wrangler.containers ?? []), { ...container, name, image }];
}

export function playerDeployment(config, declarations, env, { tenantId, worldId }) {
  if (!config.playerMedia) return;
  const { rekognitionRegion, ...settings } = config.playerMedia;
  const secrets = {};
  for (const name of [...playerMediaSecrets, "VERCEL_AI_GATEWAY_API_KEY"]) {
    const consumer =
      name === "VERCEL_AI_GATEWAY_API_KEY" ? "runtime/model-gateway" : "runtime/player-media";
    assert(
      declarations.secrets.some((s) => s.name === name && s.consumer === consumer) &&
        env[name]?.trim(),
      `playerMedia needs ${name} declared for ${consumer} and supplied at deploy`,
    );
    secrets[name] = env[name];
  }
  // Preserve the existing owner credential minimum.
  const token = secrets.PLAYER_MEDIA_OWNER;
  assert(
    token.length >= 16 && token.trim() === token,
    "PLAYER_MEDIA_OWNER needs at least 16 characters without surrounding whitespace",
  );
  secrets.PLAYER_MEDIA_OWNER = JSON.stringify({ tenantId, worldId, token });
  // The runtime addresses one check slot by name and starts it on first upload.
  const container = factoryContainer("MediaCheckDO", 1);
  return {
    plan: {
      className: container.class_name,
      maxInstances: container.max_instances,
      instanceType: container.instance_type,
    },
    container,
    vars: { PLAYER_MEDIA: JSON.stringify(settings), AWS_REGION: rekognitionRegion },
    secrets,
  };
}

export function bindPlayerMedia(wrangler, player, image) {
  const class_name = "MediaCheckDO";
  wrangler.migrations.push({ tag: "player-media", new_sqlite_classes: [class_name] });
  wrangler.durable_objects.bindings.push({ name: "MEDIA_CHECK_CONTAINERS", class_name });
  // Wrangler retains omitted secrets. Clear the scoped credential on disable.
  Object.assign(wrangler.vars, player?.vars ?? { PLAYER_MEDIA: "", PLAYER_MEDIA_OWNER: "" });
  if (player) bindContainer(wrangler, player.container, image);
}

// The plan and publication consume the same container declaration. No second Worker or route.
export async function factoryDeployment(config, declarations, env) {
  const factory = config.mediaFactory;
  if (!factory) return;
  const { maxInstances, paid, look, set, files } = factory;
  if (paid) {
    assert(
      declarations.secrets.some(
        (s) => s.name === "VERCEL_AI_GATEWAY_API_KEY" && s.consumer === "runtime/model-gateway",
      ) && env.VERCEL_AI_GATEWAY_API_KEY?.trim(),
      "Paid mediaFactory needs VERCEL_AI_GATEWAY_API_KEY declared for runtime/model-gateway and supplied at deploy",
    );
  }
  if (look || set) {
    await import("../../packages/simulator/cli/typescript-hooks.mjs");
    const { ConfigError, validateAssets } = await import("../../apps/media-factory/src/assets.ts");
    try {
      await validateAssets(factory);
    } catch (error) {
      // Deployment exposes only assertions. Keep unexpected failures private.
      if (error instanceof ConfigError) assert.fail(error.message);
      throw error;
    }
  }
  const assets = look || set || files ? JSON.stringify({ look, set, files }) : undefined;
  const digest = assets && createHash("sha256").update(assets).digest("hex");
  const settings = {
    ...pictureSettings(look, files),
    maxInstances,
    paid,
    digest,
    look: look && {
      ...(look.sounds && { sounds: true }),
      ...(look.radio && { radio: true }),
    },
  };
  const container = factoryContainer("MediaFactoryDO", maxInstances);
  return {
    plan: {
      className: container.class_name,
      maxInstances: container.max_instances,
      instanceType: container.instance_type,
      paid: !!paid,
      digest,
    },
    container,
    settings,
    assets,
    secrets: paid ? { VERCEL_AI_GATEWAY_API_KEY: env.VERCEL_AI_GATEWAY_API_KEY } : {},
  };
}

// Use the same catalog for the offline plan and the deployment that follows it.
export async function planFactory(config, declarations, env, root, directory) {
  const factory = await factoryDeployment(config, declarations, env);
  const { sceneInputs, sceneAssets, reportPaintings } = await import(
    "../../packages/world-toolchain/src/shipped-scenes.mjs"
  );
  const inventory = !!config.mediaFactory?.paid?.making.painter;
  const inputs = await sceneInputs(directory, config.mediaFactory, inventory);
  if (!inputs) return factory;
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const { collectScenes } = await import("../../packages/world-toolchain/src/scenes.mjs");
  const { picture, painter, paintings } = inputs;
  const reports = [];
  const scenes = await collectScenes(directory, picture, painter, undefined, {
    launcher: path.join(root, "scripts/dev-world.mjs"),
    log: () => {},
    allowNoVisitors: !paintings.size,
    // Replay is advisory only when there are no shipped files to validate.
    onReplayFailure: paintings.size
      ? undefined
      : () => {
          reports.push(
            "Recorded looks may be incomplete. Check local replay, playtest goldens and playtest-rulings.json before painting.",
          );
        },
  });
  reportPaintings(paintings, scenes, picture.pictureLookDigest, painter, (...words) =>
    reports.push(words.join(" ")),
  );
  if (inventory) {
    // Verified keys include the scene, recipe, picture look and configured painter.
    const before = reports.length;
    for (const [key, { scene }] of scenes) {
      if (!paintings.has(key)) reports.push(scene.place + " " + key + " missing painting");
    }
    if (reports.length > before)
      reports.push(
        "From the pack directory containing manifest.json, paint missing scenes with the deployed WORLD_MEDIA settings: npx clockgrove media scenes --limit-microusd 360000",
      );
  }
  const assets = await sceneAssets(inputs, scenes);
  return {
    ...factory,
    plan: { ...factory?.plan, sceneManifest: assets?.settings.shipped.digest, reports },
    settings: assets
      ? { ...(factory?.settings ?? { shippedOnly: true }), ...assets.settings }
      : factory?.settings,
    objects: assets?.objects,
  };
}

export function bindFactory(wrangler, deployment, image) {
  // Keep the class history across disable and re-enable, including keep_vars redeployments.
  const class_name = "MediaFactoryDO";
  wrangler.migrations.push({ tag: "world-media", new_sqlite_classes: [class_name] });
  wrangler.durable_objects.bindings.push({ name: "MEDIA_CONTAINERS", class_name });
  wrangler.vars.WORLD_MEDIA = deployment?.settings ? JSON.stringify(deployment.settings) : "";
  if (deployment?.container) bindContainer(wrangler, deployment.container, image);
}

export async function publishFactoryAssets(
  deployment,
  phase,
  executable,
  bucket,
  work,
  media = [],
) {
  const file = path.join(work, "media-asset");
  async function put(key, bytes, type) {
    await writeFile(file, bytes);
    await phase("Wrangler world media assets", executable, [
      "r2",
      "object",
      "put",
      `${bucket}/${key}`,
      "--file",
      file,
      "--content-type",
      type,
      "--remote",
    ]);
  }
  for (const { key, bytes, type } of deployment?.objects ?? []) await put(key, bytes, type);
  if (deployment?.assets)
    await put(`factory/${deployment.settings.digest}.json`, deployment.assets, "application/json");
  for (const asset of media) await put(`media/${asset.assetId}`, asset.bytes, asset.mediaType);
}
