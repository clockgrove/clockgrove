// The media desk a world's deploy runs beside it (docs/runbooks/media-desk-deploy.md): its preflight,
// the keys it derives from OpenTofu's seeds, the desk Worker and container it publishes, what it
// tells the world and the desk about each other, and its removal when the owner turns it off. The
// desk's bucket is OpenTofu's and is never removed here.
import assert from "node:assert/strict";
import { createPrivateKey } from "node:crypto";
import path from "node:path";
import { durableObjectLocationHint } from "../../infra/check-configuration.mjs";
import { mediaDeskSecretNames, mediaDeskSecrets } from "../../infra/environment-schema.ts";
import { resourcePrefix } from "../world/repository.mjs";

// What the deploy's Cloudflare token needs beyond a world's own, to publish the desk's container.
export const containerPermission = "Account › Containers: Edit";
// The desk's port in its container (apps/media-desk/src/main.ts, MEDIA_DESK_PORT).
const deskPort = 8080;
// The owner token's shortest length (apps/media-desk/src/server.ts, MIN_OWNER_TOKEN_LENGTH).
const ownerTokenLength = 16;
// 4 GiB: an iPhone photo's decode needs more memory than a smaller instance has.
const instanceType = "standard-1";

/** The desk Worker's name, and its container application's: derived from the pair's prefix. */
export const mediaDeskWorker = (world, environment) =>
  `${resourcePrefix(world, environment)}media-desk`;

/** The desk's address: a path on the world's own host. */
export const mediaDeskUrl = (config) => `https://${config.domains.runtime}/media-desk`;

/**
 * Where the desk runs and its bucket is kept: the Durable Object location hint of the database's
 * region (which is also R2's location hint), and the container's region constraint of the same
 * name, the nearest each provider allows. infra/opentofu/main.tf holds the same hints.
 */
export function mediaDeskRegion(config) {
  const hint = durableObjectLocationHint(config.resources.database.region);
  return { hint, container: hint.toUpperCase() };
}

/**
 * Every missing or wrong media desk secret, each with the parts that need it, as lines that name
 * secrets only: never a value. Empty when the desk is off or ready. The desk's settings are the
 * environment schema's (infra/environment-schema.ts, mediaDeskIssues), refused when it is read.
 * @param {{ mediaDesk?: { parts: string[] } }} config
 * @param {{ environment: string, secrets: { name: string }[] }} declarations
 * @param {Record<string, string | undefined>} env
 */
export function mediaDeskPreflight(config, declarations, env) {
  if (config.mediaDesk === undefined) return [];
  const problems = [];
  const { parts } = config.mediaDesk;
  for (const name of mediaDeskSecretNames(parts)) {
    const by = mediaDeskSecrets[name].parts.filter((part) => parts.includes(part)).join(", ");
    const value = env[name];
    if (!declarations.secrets.some((secret) => secret.name === name))
      problems.push(`${name}: not declared in ${declarations.environment}.secrets.json (${by})`);
    else if (value === undefined || value.trim() === "")
      problems.push(`${name}: missing from the deploy's environment (${by})`);
    else if (name === "MEDIA_DESK_OWNER_TOKEN" && value.trim().length < ownerTokenLength)
      problems.push(`${name}: shorter than ${ownerTokenLength} characters (${by})`);
  }
  return problems;
}

/** Refuses a desk with any missing or wrong setting, naming each one; never a value. */
export function assertMediaDeskReady(config, declarations, env) {
  const problems = mediaDeskPreflight(config, declarations, env);
  assert(problems.length === 0, `media desk not ready: ${problems.join("; ")}`);
}

/**
 * What the deploy would create and publish for the desk, shown by `pnpm world:deploy --plan`:
 * names, places and settings only. Undefined when the desk is off.
 */
export function mediaDeskPlan(config, world, environment) {
  if (config.mediaDesk === undefined) return undefined;
  const { parts } = config.mediaDesk;
  const name = mediaDeskWorker(world.slug, environment);
  const region = mediaDeskRegion(config);
  return {
    parts,
    url: mediaDeskUrl(config),
    worker: name,
    container: { name, region: region.container, instanceType },
    durableObjectLocationHint: region.hint,
    bucket: config.resources.buckets.mediaDesk
      ? { name: config.resources.buckets.mediaDesk, locationHint: region.hint }
      : null,
    keys: "the world's and the desk's Ed25519 keys, made by OpenTofu",
    world: ["MEDIA_DESK", "MEDIA_DESK_SIGNING_JWK"],
    secrets: mediaDeskSecretNames(parts),
    tokenPermission: containerPermission,
  };
}

// An Ed25519 private key's PKCS #8 encoding is this prefix followed by its 32-byte seed.
const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");

/** The private JWK of a 32-byte seed in base64, as OpenTofu's `random_bytes` gives it. */
export function seedJwk(seed) {
  const bytes = Buffer.from(seed ?? "", "base64");
  assert.equal(bytes.length, 32, "media desk key seed is not 32 bytes");
  const { kty, crv, x, d } = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, bytes]),
    format: "der",
    type: "pkcs8",
  }).export({ format: "jwk" });
  return { kty, crv, x, d };
}

const publicJwk = ({ kty, crv, x }) => ({ kty, crv, x });

/** A GroveStore URI for a place in the desk's bucket, on R2's S3 endpoint. */
const storeUri = (config, place) =>
  `s3://${config.resources.buckets.mediaDesk}/${place}?endpoint=https://${config.safeIds.cloudflareAccountId}.r2.cloudflarestorage.com&region=auto`;

/**
 * The desk's own environment, as apps/media-desk/src/main.ts reads it: its parts, both keys, the
 * places in its bucket (the holding place under `hold/`, which the bucket expires after a day) and
 * each part's settings and secrets.
 */
export function deskEnvironment({ config, worldId, keys, env }) {
  const { parts, budgetMicrousd, making, uploads } = config.mediaDesk;
  const on = (part) => parts.includes(part);
  const secrets = Object.fromEntries(
    mediaDeskSecretNames(parts).map((name) => [mediaDeskSecrets[name].desk, env[name]]),
  );
  return {
    MEDIA_DESK_PARTS: parts.join(","),
    MEDIA_DESK_PORT: String(deskPort),
    MEDIA_DESK_WORLD: worldId,
    MEDIA_DESK_WORLD_PUBLIC_JWK: JSON.stringify(publicJwk(keys.world)),
    MEDIA_DESK_PRIVATE_JWK: JSON.stringify(keys.desk),
    ...secrets,
    ...(on("uploads") || on("making")
      ? {
          MEDIA_DESK_KEEP_URI: storeUri(config, "kept"),
          MEDIA_DESK_BUDGET_MICROUSD: String(budgetMicrousd),
        }
      : {}),
    ...(on("uploads")
      ? {
          MEDIA_DESK_HOLD_URI: storeUri(config, "hold"),
          AWS_REGION: uploads.rekognitionRegion,
          MEDIA_DESK_DESCRIBE_MODEL: uploads.describeModel,
          MEDIA_DESK_DESCRIBE_PRICE: JSON.stringify(uploads.describePrice),
          MEDIA_DESK_TRANSCRIBE_MODEL: uploads.transcribeModel,
          MEDIA_DESK_TRANSCRIBE_BILLING: JSON.stringify(uploads.transcribeBilling),
          MEDIA_DESK_JUDGE_MODEL: uploads.judgeModel,
          MEDIA_DESK_JUDGE_PRICE_USD_PER_MTOK: JSON.stringify(uploads.judgePriceUsdPerMtok),
        }
      : {}),
    ...(on("making") ? { MEDIA_DESK_MAKING: JSON.stringify(making) } : {}),
  };
}

/**
 * Everything the deploy publishes for the desk, from the world's environment, the key seeds and the
 * desk's secrets: the world's `MEDIA_DESK` and signing key, and the desk Worker's Wrangler file and
 * its one secret, the container's environment. Pure, so a dry run shows it.
 * @param {{ config: any, world: { id: string, slug: string }, environment: string, seeds: { world: string, desk: string }, env: Record<string, string | undefined>, placement?: unknown, root: string }} input
 */
export function mediaDeskDeployment({ config, world, environment, seeds, env, placement, root }) {
  const keys = { world: seedJwk(seeds.world), desk: seedJwk(seeds.desk) };
  const name = mediaDeskWorker(world.slug, environment);
  const region = mediaDeskRegion(config);
  const url = mediaDeskUrl(config);
  return {
    name,
    url,
    region,
    world: {
      // The world's own requests go straight to the desk's Worker: a Worker's fetch to a host in its
      // own zone passes by that zone's Worker routes, so it would never reach the desk's address.
      services: [{ binding: "MEDIA_DESK_SERVICE", service: name }],
      vars: { MEDIA_DESK: JSON.stringify({ url, publicKey: publicJwk(keys.desk) }) },
      secrets: { MEDIA_DESK_SIGNING_JWK: JSON.stringify(keys.world) },
    },
    wrangler: {
      name,
      account_id: config.safeIds.cloudflareAccountId,
      main: path.join(root, "apps/media-desk/cloudflare/desk-worker.mjs"),
      compatibility_date: config.compatibilityDate,
      workers_dev: false,
      preview_urls: false,
      ...(placement === undefined ? {} : { placement }),
      durable_objects: { bindings: [{ name: "MEDIA_DESK", class_name: "MediaDesk" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["MediaDesk"] }],
      containers: [
        {
          name,
          class_name: "MediaDesk",
          image: path.join(root, "apps/media-desk/Dockerfile"),
          image_build_context: root,
          max_instances: 1,
          instance_type: instanceType,
          constraints: { regions: [region.container] },
        },
      ],
      vars: { MEDIA_DESK_LOCATION_HINT: region.hint, MEDIA_DESK_PORT: String(deskPort) },
    },
    secrets: {
      MEDIA_DESK_CONTAINER_ENV: JSON.stringify(
        deskEnvironment({ config, worldId: world.id, keys, env }),
      ),
    },
  };
}

const api = (accountId, suffix) =>
  `https://api.cloudflare.com/client/v4/accounts/${accountId}/${suffix}`;

/** One Cloudflare Containers call, refusing plainly a token without the permission. */
async function containers(config, token, suffix, request, init = {}) {
  const response = await request(api(config.safeIds.cloudflareAccountId, `containers/${suffix}`), {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...init.headers },
    signal: AbortSignal.timeout(30_000),
  });
  assert(
    response.status !== 401 && response.status !== 403,
    `CLOUDFLARE_API_TOKEN cannot reach Cloudflare Containers (HTTP ${response.status}): the media desk needs the permission ${containerPermission}`,
  );
  assert(
    response.ok || (init.method === "DELETE" && response.status === 404),
    `Cloudflare Containers unavailable (HTTP ${response.status})`,
  );
  return response;
}

/** The account's Container applications named `name`. */
async function containerApplications(config, token, name, request) {
  const response = await containers(config, token, "applications", request);
  const body = await response.json();
  return (Array.isArray(body) ? body : (body?.result ?? [])).filter(
    (application) => application?.name === name,
  );
}

/**
 * Checked before anything is applied: the token may publish the desk's container. It asks for a
 * credential to push an image, as Wrangler does, since a token that may only read Containers would
 * pass any reading check and stop the deploy half way. The credential lapses unused in minutes.
 */
export async function assertContainerAccess(config, token, request = fetch) {
  await containers(config, token, "registries/registry.cloudflare.com/credentials", request, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ expiration_minutes: 5, permissions: ["push", "pull"] }),
  });
}

/**
 * Turns the desk off: deletes its Container application and its Worker, which Wrangler's delete
 * would leave running. The bucket and its files stay. A part already gone is skipped, so a run
 * stopped part way is finished by the next. Returns what it removed.
 */
export async function removeMediaDesk(config, worldSlug, environment, token, request = fetch) {
  const name = mediaDeskWorker(worldSlug, environment);
  const headers = { authorization: `Bearer ${token}` };
  const removed = [];
  for (const application of await containerApplications(config, token, name, request)) {
    await containers(config, token, `applications/${application.id}`, request, {
      method: "DELETE",
    });
    removed.push(`container ${name}`);
  }
  const response = await request(
    api(config.safeIds.cloudflareAccountId, `workers/services/${name}?force=true`),
    { method: "DELETE", headers, signal: AbortSignal.timeout(30_000) },
  );
  assert(
    response.ok || response.status === 404,
    `media desk Worker not removed (HTTP ${response.status})`,
  );
  if (response.ok) removed.push(`Worker ${name}`);
  return removed;
}
