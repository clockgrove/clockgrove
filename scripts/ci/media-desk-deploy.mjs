// The media desk a world's deploy runs beside it (docs/runbooks/media-desk-deploy.md): its preflight,
// the keys it derives from OpenTofu's seeds, the desk Worker and container it publishes, what it
// tells the world and the desk about each other, and its removal when the owner turns it off. The
// desk's bucket is OpenTofu's and is never removed here.
import assert from "node:assert/strict";
import { createPrivateKey } from "node:crypto";
import { cp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { durableObjectLocationHint } from "../../infra/check-configuration.mjs";
import { mediaDeskSecretNames, mediaDeskSecrets } from "../../infra/environment-schema.ts";
import { resourcePrefix } from "../world/repository.mjs";
import { mediaDeskAddresses } from "./deployment-authority.mjs";

// What the deploy's Cloudflare token needs beyond a world's own, to publish the desk's container.
export const containerPermission = "Account › Containers: Edit";
// The desk's port in its container (apps/media-desk/src/main.ts, MEDIA_DESK_PORT).
const deskPort = 8080;
// The owner token's shortest length (apps/media-desk/src/server.ts, MIN_OWNER_TOKEN_LENGTH).
const ownerTokenLength = 16;
// 4 GiB: an iPhone photo's decode needs more memory than a smaller instance has.
const instanceType = "standard-1";

// The world's own files the desk reads, in its image: a directory of the checkout the deploy fills
// for the image's build and empties after it, at its path under the image's /clockgrove.
const worldFiles = "apps/media-desk/world";
const imageRoot = "/clockgrove";
/** Where a world repository keeps its look file, and its own sound set if it has one. */
export const mediaDeskFiles = { look: "picture/look.json", soundSet: "sounds/set.json" };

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
 * @param {{ environment: string, secrets: { name: string, consumer: string }[] }} declarations
 * @param {Record<string, string | undefined>} env
 */
export function mediaDeskPreflight(config, declarations, env) {
  if (config.mediaDesk === undefined) return [];
  const problems = [];
  const { parts } = config.mediaDesk;
  for (const name of mediaDeskSecretNames(parts)) {
    const by = mediaDeskSecrets[name].parts.filter((part) => parts.includes(part)).join(", ");
    const value = env[name];
    const declared = declarations.secrets.find((secret) => secret.name === name);
    if (declared === undefined)
      problems.push(`${name}: not declared in ${declarations.environment}.secrets.json (${by})`);
    else if (declared.consumer !== "media-desk")
      problems.push(
        `${name}: declared for ${declared.consumer} in ${declarations.environment}.secrets.json, not for media-desk (${by})`,
      );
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
 * @typedef {{ assetId: string, path: string, mediaType: string, bytes: Uint8Array }} PackMedia
 * @typedef {{ picture?: string, sounds?: string, media?: PackMedia[] }} DeskFiles
 */

/**
 * The world's own files its desk is given: `picture/`, when it holds a look file, and with making
 * `sounds/`, when it holds a sound set. Each is read by the desk's own readers, so a file the desk
 * would refuse at its start stops the deploy before anything is applied, and so does a radio play
 * asked for with no look file to give its voices. `media` holds the files the pack carries for its
 * things, whichever parts are on; a file the pack's build refuses stops the deploy too. Undefined
 * when the desk is off.
 * @param {{ mediaDesk?: { parts: string[], making?: { speech?: unknown } } }} config
 * @param {string} directory the world's
 * @returns {Promise<DeskFiles | undefined>}
 */
export async function mediaDeskWorldFiles(config, directory) {
  if (config.mediaDesk === undefined) return undefined;
  const { parts, making } = config.mediaDesk;
  const held = async (file) => {
    const found = await stat(path.join(directory, file)).catch((error) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    if (!found) return undefined;
    const own = path.join(directory, path.dirname(file));
    // A link could put any file of the deploy's machine in the image.
    for (const entry of await readdir(own, { recursive: true, withFileTypes: true }))
      assert(
        !entry.isSymbolicLink(),
        `media desk not ready: ${path.relative(directory, path.join(entry.parentPath, entry.name))} is a symbolic link`,
      );
    return own;
  };
  const read = async (file, reader) => {
    try {
      return await reader();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new assert.AssertionError({ message: `media desk not ready: ${file}: ${reason}` });
    }
  };
  const on = (part) => parts.includes(part);
  const picture = on("pictures") || on("making") ? await held(mediaDeskFiles.look) : undefined;
  const sounds = on("making") ? await held(mediaDeskFiles.soundSet) : undefined;
  await import("../../packages/simulator/cli/typescript-hooks.mjs");
  const { readLook } = await import("../../apps/media-factory/src/picture/look.ts");
  const look = picture && (await read(mediaDeskFiles.look, () => readLook(picture)));
  assert(
    making?.speech === undefined || look?.radio !== undefined,
    `media desk not ready: mediaDesk.making.speech: a radio play needs its voices, the radio block of the world's ${mediaDeskFiles.look}`,
  );
  if (sounds) {
    const { readSet } = await import("../../apps/media-factory/src/radio/set.ts");
    await read(mediaDeskFiles.soundSet, () => readSet(sounds));
  }
  const { packMediaFiles } = await import("../../apps/runtime/local/world-pack.ts");
  const media = await read("manifest.json", () => packMediaFiles(directory));
  return {
    ...(picture && { picture }),
    ...(sounds && { sounds }),
    ...(media.length > 0 && { media }),
  };
}

/** Writes exactly the files the pack's things name, and the index the desk opens them by. */
async function stageMedia(directory, media) {
  await mkdir(directory, { recursive: true });
  const index = {};
  for (const [at, { assetId, mediaType, bytes }] of media.entries()) {
    index[assetId] = { file: `${at}`, type: mediaType };
    await writeFile(path.join(directory, `${at}`), bytes);
  }
  await writeFile(path.join(directory, "index.json"), JSON.stringify(index));
}

/**
 * Runs `build`, which builds the desk's image from the checkout at `root`, with the world's own
 * files where the image reads them. Nothing of an earlier world is left there, before or after.
 * @template T
 * @param {string} root
 * @param {DeskFiles | undefined} files
 * @param {() => Promise<T>} build
 */
export async function withMediaDeskFiles(root, files, build) {
  const staged = path.join(root, worldFiles);
  await rm(staged, { recursive: true, force: true });
  try {
    const { media, ...directories } = files ?? {};
    for (const [name, from] of Object.entries(directories))
      await cp(from, path.join(staged, name), { recursive: true });
    if (media) await stageMedia(path.join(staged, "media"), media);
    return await build();
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

/**
 * What the deploy would create and publish for the desk, shown by `pnpm world:deploy --plan`:
 * names, places and settings only. Undefined when the desk is off.
 */
export function mediaDeskPlan(config, world, environment, files) {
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
    look: files?.picture ? mediaDeskFiles.look : null,
    soundSet: files?.sounds ? mediaDeskFiles.soundSet : null,
    ...(files?.media ? { media: files.media.map((file) => `media/${file.path}`) } : {}),
    keys: "the world's and the desk's Ed25519 keys, made by OpenTofu",
    world: ["MEDIA_DESK", "MEDIA_DESK_SIGNING_JWK"],
    secrets: mediaDeskSecretNames(parts),
    tokenPermission: containerPermission,
  };
}

/** The private JWK of a 32-byte seed in base64, as OpenTofu's `random_bytes` gives it. */
export function seedJwk(seed) {
  const bytes = Buffer.from(seed ?? "", "base64");
  assert.equal(bytes.length, 32, "media desk key seed is not 32 bytes");
  const { kty, crv, x, d } = createPrivateKey({
    key: bytes,
    format: "raw-private",
    asymmetricKeyType: "ed25519",
  }).export({ format: "jwk" });
  return { kty, crv, x, d };
}

const publicJwk = ({ kty, crv, x }) => ({ kty, crv, x });

/** A GroveStore URI for a place in the desk's bucket, on R2's S3 endpoint. */
const storeUri = (config, place) =>
  `s3://${config.resources.buckets.mediaDesk}/${place}?endpoint=https://${config.safeIds.cloudflareAccountId}.r2.cloudflarestorage.com&region=auto`;

/**
 * The desk's own environment, as apps/media-desk/src/main.ts reads it: its parts, both keys, the
 * places in its bucket (the holding place under `hold/`, which the bucket expires after a day), the
 * world's own files in its image and each part's settings and secrets.
 */
export function deskEnvironment({ config, worldId, keys, env, files }) {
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
    ...(files?.picture ? { MEDIA_DESK_LOOK_DIR: `${imageRoot}/${worldFiles}/picture` } : {}),
    ...(files?.sounds ? { MEDIA_DESK_SOUND_SET: `${imageRoot}/${worldFiles}/sounds` } : {}),
    ...(files?.media ? { MEDIA_DESK_AUTHORED_DIR: `${imageRoot}/${worldFiles}/media` } : {}),
    ...(on("uploads") || on("making")
      ? {
          MEDIA_DESK_KEEP_URI: storeUri(config, "kept"),
          MEDIA_DESK_BUDGET_MICROUSD: String(budgetMicrousd),
        }
      : {}),
    ...(on("uploads")
      ? {
          MEDIA_DESK_HOLD_URI: storeUri(config, "hold"),
          ...(uploads.allowUnmatchedPhotos === true
            ? { MEDIA_DESK_ALLOW_UNMATCHED_PHOTOS: "true" }
            : {}),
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
 * @param {{ config: any, world: { id: string, slug: string }, environment: string, seeds: { world: string, desk: string }, env: Record<string, string | undefined>, placement?: unknown, root: string, files?: DeskFiles }} input
 */
export function mediaDeskDeployment({
  config,
  world,
  environment,
  seeds,
  env,
  placement,
  root,
  files,
}) {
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
        deskEnvironment({ config, worldId: world.id, keys, env, files }),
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
 * Whether this deploy turns a desk off: the environment names none, and the state still holds one's
 * keys or route. Checked before anything is applied, since the removal comes after the world is
 * published: the token may remove the desk's container, and the world's Worker has not taken the
 * name of the desk's, which the removal deletes.
 */
export async function removesMediaDesk(
  config,
  worldSlug,
  environment,
  inventory,
  token,
  request = fetch,
) {
  if (config.mediaDesk || !inventory.some(({ address }) => mediaDeskAddresses.includes(address)))
    return false;
  const name = mediaDeskWorker(worldSlug, environment);
  assert(
    config.resources.worker !== name,
    `resources.worker: ${name} is the media desk's own Worker, which this deploy removes; name the world's Worker otherwise`,
  );
  await assertContainerAccess(config, token, request);
  return true;
}

/** The ids of the Durable Object namespaces the Worker `name` owns, from every page of the list. */
async function workerNamespaces(config, name, call) {
  const owned = new Set();
  const perPage = 1000;
  for (let page = 1; ; page++) {
    const response = await call(
      `workers/durable_objects/namespaces?per_page=${perPage}&page=${page}`,
    );
    assert(response.ok, `Durable Object namespaces unavailable (HTTP ${response.status})`);
    const { result, result_info: info } = await response.json();
    // As Wrangler's own findWorkerContainerApplications: no preview's or dispatched script's.
    for (const { id, script, preview, dispatch_namespace: dispatched } of result ?? [])
      if (script === name && preview === undefined && dispatched === undefined) owned.add(id);
    if (!(page * (info?.per_page ?? perPage) < (info?.total_count ?? 0))) return owned;
  }
}

/**
 * Turns the desk off: deletes the world's signing key for it, which Wrangler keeps on every
 * publication that leaves it out, then the desk's Container application and its Worker, which
 * Wrangler's delete would leave running. Only an application of the desk Worker's own Durable
 * Object is deleted; another of the same name is left and reported. The bucket and its files stay.
 * A part already gone is skipped, so a run stopped part way is finished by the next.
 * @returns {Promise<{ removed: string[], left: string[] }>}
 */
export async function removeMediaDesk(config, worldSlug, environment, token, request = fetch) {
  const name = mediaDeskWorker(worldSlug, environment);
  const call = (suffix, method = "GET") =>
    request(api(config.safeIds.cloudflareAccountId, suffix), {
      method,
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
  const removed = [];
  const left = [];
  const remove = async (suffix, what) => {
    const response = await call(suffix, "DELETE");
    assert(
      response.ok || response.status === 404,
      `media desk: ${what} not removed (HTTP ${response.status})`,
    );
    if (response.ok) removed.push(what);
  };
  const signing = "MEDIA_DESK_SIGNING_JWK";
  const worldSecrets = `workers/scripts/${config.resources.worker}/secrets`;
  const held = await call(worldSecrets);
  assert(held.ok, `the world's Worker secrets unavailable (HTTP ${held.status})`);
  if ((await held.json()).result?.some(({ name: bound }) => bound === signing))
    await remove(`${worldSecrets}/${signing}?url_encoded=true`, `the world's ${signing}`);
  // Read while the desk's Worker is there: deleting it deletes its namespaces, not its container.
  const owned = await workerNamespaces(config, name, call);
  const listed = await (await containers(config, token, "applications", request)).json();
  for (const application of Array.isArray(listed) ? listed : (listed?.result ?? [])) {
    if (owned.has(application?.durable_objects?.namespace_id)) {
      await containers(config, token, `applications/${application.id}`, request, {
        method: "DELETE",
      });
      removed.push(`container ${application.name}`);
    } else if (application?.name === name) left.push(`container ${name} (${application.id})`);
  }
  await remove(`workers/services/${name}?force=true`, `Worker ${name}`);
  return { removed, left };
}
