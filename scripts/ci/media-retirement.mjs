import assert from "node:assert/strict";
import { resourcePrefix } from "../world/repository.mjs";
import { retiredMediaService } from "./deployment-authority.mjs";

const priorWorker = (world, environment) => `${resourcePrefix(world, environment)}media-desk`;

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
    `CLOUDFLARE_API_TOKEN cannot reach Cloudflare Containers (HTTP ${response.status}): media needs the permission Account › Containers: Edit`,
  );
  assert(
    response.ok || (init.method === "DELETE" && response.status === 404),
    `Cloudflare Containers unavailable (HTTP ${response.status})`,
  );
  return response;
}

/**
 * Checked before anything is applied: the token may publish a container. It asks for a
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

export async function needsMediaRetirement(
  config,
  worldSlug,
  environment,
  inventory,
  token,
  request = fetch,
) {
  if (!inventory.some(({ address }) => retiredMediaService.includes(address))) return false;
  const name = priorWorker(worldSlug, environment);
  assert(config.resources.worker !== name, `resources.worker: ${name} is being retired`);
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
 * Wrangler inherits omitted secrets. Remove the old signing key explicitly, then
 * retire only applications bound to the former Worker's own namespaces.
 * @returns {Promise<{ removed: string[], left: string[] }>}
 */
export async function retireMediaService(config, worldSlug, environment, token, request = fetch) {
  const name = priorWorker(worldSlug, environment);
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
      `media retirement: ${what} not removed (HTTP ${response.status})`,
    );
    if (response.ok) removed.push(what);
  };
  const signing = "MEDIA_DESK_SIGNING_JWK";
  const worldSecrets = `workers/scripts/${config.resources.worker}/secrets`;
  const held = await call(worldSecrets);
  assert(held.ok, `the world's Worker secrets unavailable (HTTP ${held.status})`);
  if ((await held.json()).result?.some(({ name: bound }) => bound === signing))
    await remove(`${worldSecrets}/${signing}?url_encoded=true`, `the world's ${signing}`);
  // Read while the old Worker is there: deleting it deletes its namespaces, not its container.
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
