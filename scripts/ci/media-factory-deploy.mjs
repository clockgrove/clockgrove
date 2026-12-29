import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pictureSettings } from "../../infra/media-factory.ts";

// The plan and publication consume the same container declaration. No second Worker or route.
export function factoryDeployment(config, declarations, env, root) {
  assert(
    !config.mediaDesk?.parts.some((part) => part !== "uploads"),
    "Use mediaFactory for pictures and sound. mediaDesk only handles uploads.",
  );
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
  const container = {
    class_name: "MediaFactoryDO",
    image: path.join(root, "apps/media-factory/Dockerfile"),
    image_build_context: root,
    max_instances: maxInstances,
    instance_type: "standard-1",
  };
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

export function bindFactory(wrangler, deployment) {
  // Keep the class history across disable and re-enable, including keep_vars redeployments.
  const class_name = "MediaFactoryDO";
  wrangler.migrations.push({ tag: "world-media", new_sqlite_classes: [class_name] });
  wrangler.durable_objects.bindings.push({ name: "MEDIA_CONTAINERS", class_name });
  wrangler.vars.WORLD_MEDIA = deployment ? JSON.stringify(deployment.settings) : "";
  if (deployment) wrangler.containers = [...(wrangler.containers ?? []), deployment.container];
}

export async function publishFactoryAssets(deployment, phase, executable, bucket, work) {
  if (!deployment?.assets) return;
  const file = path.join(work, "factory.json");
  await writeFile(file, deployment.assets);
  await phase("Wrangler world media assets", executable, [
    "r2",
    "object",
    "put",
    `${bucket}/factory/${deployment.settings.digest}.json`,
    "--file",
    file,
    "--content-type",
    "application/json",
    "--remote",
  ]);
}
