// A world that doesn't turn its media desk on deploys exactly what it did before the desk could be
// deployed: the same Worker variables and the same declared secrets, pinned here as literals.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { declaredSecrets, readJson } from "../../infra/check-configuration.mjs";
import { worldEnvironmentSchema } from "../../infra/environment-schema.ts";
import { mediaSearchBindings, workerVariables } from "../../scripts/ci/deploy.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const prefix = "clockgrove-clockgrove-test-world--development--";

it("publishes the same variables and asks for the same secrets for a world without a desk", async () => {
  const config = worldEnvironmentSchema("clockgrove-test-world").parse(
    await readJson(root, "worlds/fixture/deploy/environments/development.json"),
  );
  const wrangler = await readJson(root, "worlds/fixture/deploy/wrangler/development.json");
  expect(config.mediaDesk).toBeUndefined();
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
    MODERATION_SHADOW_CONFIG: "",
    BRING_MEDIA: "",
  });
  // An earlier desk's variable goes; a file keeping earlier vars gets it blank, which reads as off.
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
    "WORLD_AUTHORIZATION_DATABASE_URL",
    "MODEL_PROVIDER_API_KEY",
    "TURNSTILE_SECRET_KEY",
    "CF_ACCESS_CLIENT_SECRET",
    "SENTRY_OTLP_TOKEN",
    "ARTIFACT_KEYRING",
  ]);
});
