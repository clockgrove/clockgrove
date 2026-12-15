// `pnpm infra:retire` against a fake Cloudflare, Neon, state bucket and GitHub, with a fake `tofu`
// process, retiring staging as a commit of the fixture world deployed it.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { root } from "../../scripts/ci/evidence.mjs";
import { retire } from "../../scripts/infra-retire.mjs";
import { readWorld } from "../../scripts/world/repository.mjs";

const fixtureWorld = await readWorld(path.join(root, "worlds/fixture"));
const current = JSON.parse(
  await readFile(path.join(root, "worlds/fixture/deploy/environments/staging.json"), "utf8"),
);
const account = current.safeIds.cloudflareAccountId;
const backup =
  "clockgrove-test-world/staging/backups/2026-11-11T08-00-00-000Z-routing-659aa0e00000.tfstate";
// Credentials are placeholders the fakes accept; only the state bucket's name is read back.
const env = {
  PATH: process.env.PATH,
  ...Object.fromEntries(
    [
      "CLOUDFLARE_API_TOKEN",
      "NEON_API_KEY",
      "INFRA_STATE_ACCESS_KEY_ID",
      "INFRA_STATE_SECRET_ACCESS_KEY",
      "GITHUB_TOKEN",
    ].map((name) => [name, "placeholder"]),
  ),
  INFRA_STATE_BUCKET: "clockgrove-staging-state",
  GITHUB_REPOSITORY: "owner/clockgrove",
};
let repository;
let oldCommit;
let otherAccountCommit;
let otherWorldCommit;
let foreignWorkflowCommit;
let foreignWorkerCommit;
let secretWorkflowCommit;
let pastedWorkflowCommit;
let preWorldCommit;
let preWorldForeignCommit;
const pastedName = ["sk", "proj", "abcdefghijklmnopqrstuvwx"].join("-");
// The world identity a commit's manifest holds; retire reads only its id.
const manifestOf = (id) => JSON.stringify({ id, version: "1.0.0" });

// A repository whose commits hold today's fixture-world staging environment and infra/, then
// another account, another world and a Workflow named for another world.
beforeAll(async () => {
  repository = await mkdtemp(path.join(os.tmpdir(), "clockgrove-retire-test-"));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", ...args], {
      cwd: repository,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  const old = (file) => readFile(path.join(root, file), "utf8");
  for (const directory of [
    "infra/opentofu",
    "worlds/fixture/deploy/environments",
    "worlds/fixture/deploy/wrangler",
  ])
    await mkdir(path.join(repository, directory), { recursive: true });
  for (const file of [
    "worlds/fixture/deploy/environments/staging.json",
    "worlds/fixture/deploy/wrangler/staging.json",
    "infra/opentofu/main.tf",
  ])
    await writeFile(path.join(repository, file), await old(file));
  await writeFile(
    path.join(repository, "worlds/fixture/manifest.json"),
    manifestOf(fixtureWorld.id),
  );
  git("add", ".");
  git("commit", "-qm", "deployed");
  oldCommit = git("rev-parse", "HEAD");
  const manifest = path.join(repository, "worlds/fixture/deploy/environments/staging.json");
  await writeFile(manifest, (await readFile(manifest, "utf8")).replace(account, "1".repeat(32)));
  git("commit", "-qam", "another account");
  otherAccountCommit = git("rev-parse", "HEAD");
  git("reset", "-q", "--hard", oldCommit);
  await writeFile(
    path.join(repository, "worlds/fixture/manifest.json"),
    manifestOf("harbour.world"),
  );
  git("commit", "-qam", "another world");
  otherWorldCommit = git("rev-parse", "HEAD");
  git("reset", "-q", "--hard", oldCommit);
  // The right world id and buckets, but one Workflow named for another world's staging.
  const wrangler = path.join(repository, "worlds/fixture/deploy/wrangler/staging.json");
  await writeFile(
    wrangler,
    (await readFile(wrangler, "utf8")).replace(
      '"clockgrove-clockgrove-test-world--staging--agent-job"',
      '"clockgrove-harbour-world--staging--agent-job"',
    ),
  );
  git("commit", "-qam", "a Workflow of another world");
  foreignWorkflowCommit = git("rev-parse", "HEAD");
  // A credential pasted where a Workflow's name belongs.
  git("reset", "-q", "--hard", oldCommit);
  await writeFile(
    wrangler,
    (await readFile(wrangler, "utf8")).replace(
      '"clockgrove-clockgrove-test-world--staging--agent-job"',
      '"Sk_Live_1234567890abcdefGHIJ_secret"',
    ),
  );
  git("commit", "-qam", "a credential as a Workflow name");
  secretWorkflowCommit = git("rev-parse", "HEAD");
  // A credential shaped as a resource name, built at run time, where a Workflow's name belongs.
  git("reset", "-q", "--hard", oldCommit);
  await writeFile(
    wrangler,
    (await readFile(wrangler, "utf8")).replace(
      '"clockgrove-clockgrove-test-world--staging--agent-job"',
      JSON.stringify(pastedName),
    ),
  );
  git("commit", "-qam", "a resource-shaped credential as a Workflow name");
  pastedWorkflowCommit = git("rev-parse", "HEAD");
  // Only the Wrangler Worker names another world's staging.
  git("reset", "-q", "--hard", oldCommit);
  await writeFile(
    wrangler,
    (await readFile(wrangler, "utf8")).replace(
      '"name": "clockgrove-clockgrove-test-world--staging--runtime"',
      '"name": "clockgrove-harbour-world--staging--runtime"',
    ),
  );
  git("commit", "-qam", "a Worker of another world");
  foreignWorkerCommit = git("rev-parse", "HEAD");
  // Before the world scope (#402): Clockgrove's own staging in infra/, `clockgrove-staging-` names
  // and a main.tf declaring no world. Only what retire reads of main.tf is kept.
  git("reset", "-q", "--hard", oldCommit);
  git("rm", "-rq", "worlds/fixture/deploy");
  const toPreWorld = (file) =>
    readFile(path.join(root, "worlds/fixture/deploy", file), "utf8").then((text) =>
      text
        .replaceAll("clockgrove-clockgrove-test-world--staging--", "clockgrove-staging-")
        .replaceAll("clockgrove-clockgrove-test-world_staging_", "clockgrove-staging-"),
    );
  for (const directory of ["environments", "wrangler"]) {
    await mkdir(path.join(repository, "infra", directory), { recursive: true });
    await writeFile(
      path.join(repository, `infra/${directory}/staging.json`),
      await toPreWorld(`${directory}/staging.json`),
    );
  }
  await writeFile(
    path.join(repository, "infra/opentofu/main.tf"),
    [
      'variable "environment" {}',
      'resource "neon_project" "world" {\n  lifecycle { prevent_destroy = true }\n}',
      'resource "cloudflare_ruleset" "rate_limit" {\n  name = "clockgrove-${var.environment}-rate-limit"\n}',
      'resource "cloudflare_ruleset" "waf" {\n  name = "clockgrove-${var.environment}-waf"\n}',
      "",
    ].join("\n"),
  );
  git("add", ".");
  git("commit", "-qm", "before the world scope");
  preWorldCommit = git("rev-parse", "HEAD");
  // Its Workflow is named as world `staging.x`'s staging would name it.
  const preWorldWrangler = path.join(repository, "infra/wrangler/staging.json");
  await writeFile(
    preWorldWrangler,
    (await readFile(preWorldWrangler, "utf8")).replace(
      '"clockgrove-staging-agent-job"',
      '"clockgrove-staging-x--staging--agent-job"',
    ),
  );
  git("commit", "-qam", "a world's Workflow before the world scope");
  preWorldForeignCommit = git("rev-parse", "HEAD");
});
afterAll(() => rm(repository, { recursive: true, force: true }));

// The attribute holding each kind's name in a planned delete's prior state.
const nameField = { queue: "queue_name", route: "script", lifecycle: "bucket_name" };

// The raw OpenTofu state of what `tofu` (address -> [kind, name]) holds, each instance's ID made
// from its address.
const rawState = (tofu) =>
  JSON.stringify({
    version: 4,
    resources: [...tofu].map(([address, [, name]]) => {
      const [, type, resource, key] = /^([^.]+)\.([^[]+)(?:\[(.*)\])?$/u.exec(address);
      return {
        mode: "managed",
        type,
        name: resource,
        instances: [
          { index_key: key && JSON.parse(key), attributes: { id: `id-${address}`, name } },
        ],
      };
    }),
  });

// The old deployment, as the two providers and the state bucket hold it, and every change made.
// `named` and `keys` are the deployment's name prefix and state keys' prefix: the fixture world's
// staging pair by default.
function fakeWorld(
  named = "clockgrove-clockgrove-test-world--staging--",
  keys = "clockgrove-test-world/staging/",
) {
  const world = {
    scripts: new Set([`${named}runtime`, "another-worker"]),
    workflows: new Set([`${named}ingestion`, `${named}agent-job`]),
    buckets: new Map([
      [`${named}artifacts`, new Set(["runs/1.json", "runs/2.json"])],
      [`${named}assets`, new Set(["pack/map.png"])],
      [`${named}backups`, new Set()],
      ["clockgrove-staging-state", new Set()],
    ]),
    // What OpenTofu owns, by address and name.
    tofu: new Map([
      ['cloudflare_queue.runtime["worldReactions"]', ["queue", `${named}reactions`]],
      ['cloudflare_r2_bucket.artifacts["artifacts"]', ["bucket", `${named}artifacts`]],
      ['cloudflare_r2_bucket.artifacts["assets"]', ["bucket", `${named}assets`]],
      ['cloudflare_r2_bucket.artifacts["backups"]', ["bucket", `${named}backups`]],
      ["cloudflare_hyperdrive_config.world[0]", ["hyperdrive", `${named}postgres`]],
      ["cloudflare_ruleset.waf[0]", ["ruleset", `${named}waf`]],
      ["cloudflare_workers_route.runtime[0]", ["route", `${named}runtime`]],
      ["neon_project.world[0]", ["neon", `${named}postgres`]],
    ]),
    // The state object is what `tofu` holds now.
    state: new Map([
      [`${keys}terraform.tfstate`, () => rawState(world.tofu)],
      [`${keys}backups/2026-11-10T08-00-00-000Z-routing-0aa0e0000000.tfstate`, "{}"],
      [backup.replace("clockgrove-test-world/staging/", keys), "{}"],
    ]),
    // Queues the Worker consumes: Cloudflare refuses to delete it until none is left.
    consumers: new Set([`${named}reactions`]),
    runs: [],
    requests: 0,
    // Reads of the Cloudflare API: none may come before the state shows the commit's deployment.
    cloudflareReads: 0,
    changes: [],
    lifted: undefined,
    // A destroy apply's failure at one address, `{ address, detail }`, after destroying the rest.
    failing: undefined,
  };
  const owned = (kind) =>
    [...world.tofu.values()].filter(([type]) => type === kind).map(([, name]) => name);
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const listed = (result) =>
    json({
      success: true,
      result,
      result_info: { total_count: result.length, cursor: "" },
    });
  world.fetch = async (input, init = {}) => {
    world.requests++;
    const url = new URL(input);
    const method = init.method ?? "GET";
    if (url.host === "api.github.com")
      return json({
        workflow_runs: world.runs.filter((run) => run.status === url.searchParams.get("status")),
      });
    if (url.host === `${account}.r2.cloudflarestorage.com`) {
      expect(method).toBe("GET");
      const key = url.pathname.split("/").slice(2).join("/");
      const value = world.state.get(key);
      if (key)
        return world.state.has(key)
          ? new Response(typeof value === "function" ? value() : value)
          : json({}, 404);
      const prefix = url.searchParams.get("prefix");
      const keys = [...world.state.keys()].filter((name) => name.startsWith(prefix));
      return new Response(
        `<ListBucketResult>${keys.map((name) => `<Key>${name}</Key>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`,
      );
    }
    if (url.host === "console.neon.tech")
      return json({
        projects: owned("neon").map((name) => ({ id: "neon-1", name })),
      });
    expect(url.host).toBe("api.cloudflare.com");
    world.cloudflareReads++;
    const route = url.pathname.replace(/^\/client\/v4\/(?:accounts|zones)\/[^/]+\//u, "");
    if (Number(url.searchParams.get("page") ?? 1) > 1) return listed([]);
    const objects = /^r2\/buckets\/([^/]+)\/objects\/?(.*)$/u.exec(route);
    if (method === "DELETE" && route.startsWith("queues/")) {
      world.consumers.delete(route.split("/")[1].replace(/^q-/u, ""));
      world.changes.push(route);
      return json({ success: true, result: null });
    }
    if (method === "DELETE" && route.startsWith("workers/scripts/")) {
      expect(url.searchParams.get("force")).toBe("true");
      if (world.consumers.size)
        return json(
          { success: false, errors: [{ code: 10064, message: "consumer for a Queue" }] },
          400,
        );
      world.scripts.delete(decodeURIComponent(route.replace("workers/scripts/", "")));
      world.changes.push(route);
      return json({ success: true, result: null });
    }
    if (method === "DELETE") {
      const [, bucket, key] = objects ?? [];
      if (objects) world.buckets.get(bucket).delete(decodeURIComponent(key));
      else world.workflows.delete(route.replace("workflows/", ""));
      world.changes.push(objects ? `empty ${bucket}/${decodeURIComponent(key)}` : route);
      return json({ success: true, result: null });
    }
    if (objects) return listed([...world.buckets.get(objects[1])].map((key) => ({ key })));
    const names = {
      "workers/scripts": [...world.scripts].map((id) => ({ id })),
      workflows: [...world.workflows].map((name) => ({ name })),
      "workers/durable_objects/namespaces": [...world.scripts].map((script) => ({ script })),
      queues: owned("queue").map((queue_name) => ({
        queue_name,
        queue_id: `q-${queue_name}`,
        consumers: world.consumers.has(queue_name)
          ? [
              {
                consumer_id: "c-1",
                script: `${named}runtime`,
                type: "worker",
              },
            ]
          : [],
      })),
      "hyperdrive/configs": owned("hyperdrive").map((name) => ({ name })),
      "ai-gateway/gateways": [],
      "challenges/widgets": [],
      "access/service_tokens": [],
      rulesets: owned("ruleset").map((name) => ({ name })),
      "workers/routes": owned("route").map((script) => ({ script })),
    };
    if (route === "r2/buckets")
      return json({
        success: true,
        result: {
          buckets: [...world.buckets.keys()].map((name) => ({ name })),
        },
      });
    expect(names).toHaveProperty([route]);
    return listed(names[route]);
  };
  // `tofu`: a destroy fails, as the providers do, on a bucket still holding objects or a queue the
  // Worker still consumes.
  world.run = async (_executable, args, { cwd }) => {
    const done = (stdout = "") => ({
      status: 0,
      signal: null,
      stdout,
      stderr: "",
    });
    const [command] = args;
    if (command === "plan") {
      const main = await readFile(path.join(cwd, "main.tf"), "utf8");
      const backend = JSON.parse(await readFile(path.join(cwd, "backend.tf.json"), "utf8"));
      world.lifted = !main.includes("prevent_destroy") && backend.terraform.backend.s3.bucket;
      world.plan = {
        key: backend.terraform.backend.s3.key,
        world: args.some((arg) => arg.startsWith("-var=world=")),
      };
    }
    if (command === "show")
      return done(
        JSON.stringify({
          resource_changes: [...world.tofu].map(([address, [kind, name]]) => ({
            address,
            type: address.split(".")[0],
            change: {
              actions: ["delete"],
              before: { [nameField[kind] ?? "name"]: name },
            },
          })),
        }),
      );
    if (command === "state") {
      world.tofu.delete(args[2]);
      world.changes.push(`state rm ${args[2]}`);
    }
    if (command === "apply") {
      if (
        world.scripts.has(`${named}runtime`) ||
        owned("bucket").some((name) => world.buckets.get(name).size)
      )
        return { ...done(), status: 1 };
      const { failing } = world;
      if (failing && world.tofu.has(failing.address)) {
        for (const name of owned("bucket")) world.buckets.delete(name);
        for (const address of world.tofu.keys())
          if (address !== failing.address) world.tofu.delete(address);
        world.changes.push(`tofu destroy failed at ${failing.address}`);
        const event = (body) => JSON.stringify(body);
        return {
          ...done(
            [
              event({
                type: "apply_errored",
                hook: { resource: { addr: failing.address }, action: "delete" },
              }),
              event({
                type: "diagnostic",
                diagnostic: {
                  severity: "error",
                  summary: "failed to make http request",
                  detail: failing.detail,
                },
              }),
            ].join("\n"),
          ),
          status: 1,
        };
      }
      for (const name of owned("bucket")) world.buckets.delete(name);
      world.tofu.clear();
      world.changes.push("tofu destroy");
    }
    return done();
  };
  return world;
}

const retireWith = (world, commit, remove, deployed = fixtureWorld) => {
  const lines = [];
  const run = retire("staging", commit, {
    world: deployed,
    remove,
    env,
    request: world.fetch,
    run: world.run,
    repository,
    log: (line) => lines.push(line),
  });
  return run.then(() => lines);
};

it("lists everything a dry run would delete and deletes nothing", async () => {
  const world = fakeWorld();
  const lines = await retireWith(world, oldCommit, false);
  expect(lines).toEqual([
    `newest state backup: clockgrove-staging-state/${backup}`,
    "Worker: clockgrove-clockgrove-test-world--staging--runtime",
    "Queue consumer: clockgrove-clockgrove-test-world--staging--reactions -> clockgrove-clockgrove-test-world--staging--runtime",
    "Workflow: clockgrove-clockgrove-test-world--staging--ingestion",
    "Workflow: clockgrove-clockgrove-test-world--staging--agent-job",
    "bucket clockgrove-clockgrove-test-world--staging--artifacts: 2 objects",
    "  object clockgrove-clockgrove-test-world--staging--artifacts/runs/1.json",
    "  object clockgrove-clockgrove-test-world--staging--artifacts/runs/2.json",
    "bucket clockgrove-clockgrove-test-world--staging--assets: 1 objects",
    "  object clockgrove-clockgrove-test-world--staging--assets/pack/map.png",
    "bucket clockgrove-clockgrove-test-world--staging--backups: 0 objects",
    ...[...world.tofu].map(([address, [, name]]) => `OpenTofu destroys: ${address} (${name})`),
    "dry run: nothing deleted; dispatch again with dry_run off to delete the above",
  ]);
  expect(world.changes).toEqual([]);
  expect(world.lifted).toBe("clockgrove-staging-state");
  expect(world.tofu.size).toBe(8);
});

// A world repository outside the checkout: its commit holds the old deploy/ inputs and pins the
// Clockgrove commit whose infra/ deployed them; its working tree holds today's inputs.
it("retires an external world's commit from its own repository and its Clockgrove pin", async () => {
  const external = await mkdtemp(path.join(os.tmpdir(), "clockgrove-retire-world-"));
  try {
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", ...args], {
        cwd: external,
        encoding: "utf8",
      }).trim();
    git("init", "-q");
    for (const directory of ["deploy/environments", "deploy/wrangler"])
      await mkdir(path.join(external, directory), { recursive: true });
    const files = [
      "deploy/environments/staging.json",
      "deploy/environments/staging.secrets.json",
      "deploy/wrangler/staging.json",
    ];
    const at = (file) => path.join(external, file);
    // The old names as the test repository's old commit holds them; the secret declaration is today's.
    for (const file of files)
      await writeFile(
        at(file),
        file.endsWith(".secrets.json")
          ? await readFile(path.join(root, "worlds/fixture", file))
          : execFileSync("git", ["show", `${oldCommit}:worlds/fixture/${file}`], {
              cwd: repository,
            }),
      );
    await writeFile(at("CLOCKGROVE_COMMIT"), `${oldCommit}\n`);
    await writeFile(at("manifest.json"), manifestOf("clockgrove.test-world"));
    git("add", ".");
    git("commit", "-qm", "deployed");
    const worldCommit = git("rev-parse", "HEAD");
    for (const file of files)
      await writeFile(at(file), await readFile(path.join(root, "worlds/fixture", file), "utf8"));
    const world = fakeWorld();
    const lines = await retireWith(world, worldCommit, false, {
      directory: external,
      // Its inputs are the fixture world's, whose names carry the fixture world's slug.
      id: "clockgrove.test-world",
      slug: "clockgrove-test-world",
    });
    expect(lines.at(-1)).toBe(
      "dry run: nothing deleted; dispatch again with dry_run off to delete the above",
    );
    expect(lines).toContain("Worker: clockgrove-clockgrove-test-world--staging--runtime");
    expect(world.tofu.size).toBe(8);
    expect(world.changes).toEqual([]);
  } finally {
    await rm(external, { recursive: true, force: true });
  }
});

it("deletes in the runbook's order and leaves no old name", async () => {
  const world = fakeWorld();
  const lines = await retireWith(world, oldCommit, true);
  expect(world.changes).toEqual([
    "queues/q-clockgrove-clockgrove-test-world--staging--reactions/consumers/c-1",
    "workers/scripts/clockgrove-clockgrove-test-world--staging--runtime",
    "workflows/clockgrove-clockgrove-test-world--staging--ingestion",
    "workflows/clockgrove-clockgrove-test-world--staging--agent-job",
    "empty clockgrove-clockgrove-test-world--staging--artifacts/runs/1.json",
    "empty clockgrove-clockgrove-test-world--staging--artifacts/runs/2.json",
    "empty clockgrove-clockgrove-test-world--staging--assets/pack/map.png",
    "tofu destroy",
  ]);
  expect([...world.scripts]).toEqual(["another-worker"]);
  expect([...world.buckets.keys()]).toEqual(["clockgrove-staging-state"]);
  expect([...world.state.keys()]).toContain(backup);
  expect(lines.at(-1)).toBe(
    `retired staging from ${oldCommit}: no name from it remains but the metrics dataset clockgrove-clockgrove-test-world--staging--metrics`,
  );
});

it("refuses another account, an unknown environment, a held lock and a running deploy", async () => {
  const world = fakeWorld();
  await expect(retireWith(world, otherAccountCommit, true)).rejects.toThrow(
    `commit ${otherAccountCommit} names a different Cloudflare account for staging`,
  );
  expect(world.requests).toBe(0);
  await expect(
    retire("preview", oldCommit, {
      world: fixtureWorld,
      env,
      request: world.fetch,
      run: world.run,
      repository,
    }),
  ).rejects.toThrow("preview is not a hosted environment");
  world.runs.push({ id: 7, status: "waiting" });
  await expect(retireWith(world, oldCommit, true)).rejects.toThrow(
    "a Guarded release run may deploy (7 (waiting))",
  );
  world.runs.length = 0;
  world.state.set(
    "clockgrove-test-world/staging/terraform.tfstate.tflock",
    JSON.stringify({ ID: "lock-1", Who: "ci" }),
  );
  await expect(retireWith(world, oldCommit, true)).rejects.toThrow(/held by ci .*nothing retired/u);
  expect(world.changes).toEqual([]);
});

it("refuses a commit of another world before any request", async () => {
  const world = fakeWorld();
  for (const remove of [false, true])
    await expect(retireWith(world, otherWorldCommit, remove)).rejects.toThrow(
      `commit ${otherWorldCommit} deploys another world than clockgrove.test-world; refused`,
    );
  expect(world.requests).toBe(0);
  expect(world.changes).toEqual([]);
});

it("refuses a commit naming a Workflow outside this pair's prefix before any request", async () => {
  const world = fakeWorld();
  for (const remove of [false, true])
    await expect(retireWith(world, foreignWorkflowCommit, remove)).rejects.toThrow(
      `commit ${foreignWorkflowCommit} names clockgrove-harbour-world--staging--agent-job outside this world's staging prefix clockgrove-clockgrove-test-world--staging--; refused`,
    );
  expect(world.requests).toBe(0);
  expect(world.changes).toEqual([]);
  expect([...world.workflows]).toContain("clockgrove-clockgrove-test-world--staging--agent-job");
});

it("deletes nothing when this pair's state does not hold the commit's deployment", async () => {
  const world = fakeWorld();
  // The pair's state is empty: the commit's Worker and buckets may be another world's.
  world.tofu.clear();
  for (const remove of [false, true])
    await expect(retireWith(world, oldCommit, remove)).rejects.toThrow(
      `the state of clockgrove-test-world/staging holds no bucket clockgrove-clockgrove-test-world--staging--artifacts, clockgrove-clockgrove-test-world--staging--assets, clockgrove-clockgrove-test-world--staging--backups of commit ${oldCommit}; it did not deploy this world's staging; refused`,
    );
  expect(world.changes).toEqual([]);
  expect(world.cloudflareReads).toBe(0);
  expect([...world.scripts]).toContain("clockgrove-clockgrove-test-world--staging--runtime");
});

it("refuses a Wrangler Worker of another world, naming it, before any request", async () => {
  const world = fakeWorld();
  for (const remove of [false, true])
    await expect(retireWith(world, foreignWorkerCommit, remove)).rejects.toThrow(
      `commit ${foreignWorkerCommit} names clockgrove-harbour-world--staging--runtime outside this world's staging prefix clockgrove-clockgrove-test-world--staging--; refused`,
    );
  expect(world.requests).toBe(0);
  expect(world.changes).toEqual([]);
});

it("withholds a refused name that is not shaped as a resource name", async () => {
  const world = fakeWorld();
  const failure = retireWith(world, secretWorkflowCommit, true);
  await expect(failure).rejects.toThrow(
    `commit ${secretWorkflowCommit} names a value that is not a resource name (withheld) outside this world's staging prefix`,
  );
  await expect(failure).rejects.not.toThrow(/Sk_Live|abcdefGHIJ/u);
  expect(world.requests).toBe(0);
});

it("withholds a refused name shaped as a resource name that holds a secret shape", async () => {
  const world = fakeWorld();
  const failure = retireWith(world, pastedWorkflowCommit, true);
  await expect(failure).rejects.toThrow(
    `commit ${pastedWorkflowCommit} names a value that is not a resource name (withheld) outside this world's staging prefix`,
  );
  await expect(failure).rejects.not.toThrow(pastedName);
  expect(world.requests).toBe(0);
  expect(world.changes).toEqual([]);
});

it("withholds a secret-shaped newest backup key from the log and the step summary", async () => {
  const world = fakeWorld();
  // It sorts after every dated backup, so it is the newest.
  world.state.set(`clockgrove-test-world/staging/backups/${pastedName}.tfstate`, "{}");
  const directory = await mkdtemp(path.join(os.tmpdir(), "retire-summary-"));
  const summary = path.join(directory, "summary.md");
  try {
    const lines = [];
    await retire("staging", oldCommit, {
      world: fixtureWorld,
      remove: false,
      env: { ...env, GITHUB_STEP_SUMMARY: summary },
      request: world.fetch,
      run: world.run,
      repository,
      log: (line) => lines.push(line),
    });
    const withheld = "a value that is not a backup key of this pair (withheld)";
    expect(lines[0]).toBe(`newest state backup: clockgrove-staging-state/${withheld}`);
    expect(await readFile(summary, "utf8")).toBe(`Newest state backup: \`${withheld}\`\n`);
    expect(lines.join("\n")).not.toContain(pastedName);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("names only the endpoint's kind when Cloudflare refuses a delete", async () => {
  const world = fakeWorld();
  const artifacts = "clockgrove-clockgrove-test-world--staging--artifacts";
  world.buckets.get(artifacts).add(`runs/${pastedName}.json`);
  const fetcher = world.fetch;
  world.fetch = async (input, init = {}) =>
    (init.method ?? "GET") === "DELETE" && decodeURIComponent(String(input)).includes(pastedName)
      ? new Response(JSON.stringify({ success: false, errors: [{ code: 10007 }] }), {
          status: 403,
        })
      : fetcher(input, init);
  const error = await retireWith(world, oldCommit, true).catch((caught) => caught);
  expect(error.message).toBe(
    "Cloudflare DELETE r2/buckets/…/objects/… refused (HTTP 403, codes 10007)",
  );
});

it("does not take a lifecycle or queue of a bucket's name as the bucket in state", async () => {
  const world = fakeWorld();
  // The state lost the assets bucket; a lifecycle and a queue still carry its name.
  const assets = "clockgrove-clockgrove-test-world--staging--assets";
  world.tofu.delete('cloudflare_r2_bucket.artifacts["assets"]');
  world.tofu.set('cloudflare_r2_bucket_lifecycle.retention["assets"]', ["lifecycle", assets]);
  world.tofu.set('cloudflare_queue.runtime["assets"]', ["queue", assets]);
  for (const remove of [false, true])
    await expect(retireWith(world, oldCommit, remove)).rejects.toThrow(
      `the state of clockgrove-test-world/staging holds no bucket ${assets} of commit ${oldCommit}`,
    );
  expect(world.changes).toEqual([]);
  expect(world.cloudflareReads).toBe(0);
  expect(world.buckets.get(assets).size).toBe(1);
});

it("refuses a destroy plan of another deployment than the commit's", async () => {
  const world = fakeWorld();
  // The state now holds a later deployment under other names, made after the commit's retired.
  world.scripts.delete("clockgrove-clockgrove-test-world--staging--runtime");
  for (const [address, [kind, name]] of world.tofu)
    world.tofu.set(address, [
      kind,
      name.replace(
        "clockgrove-clockgrove-test-world--staging--",
        "clockgrove-clockgrove-test-world--staging--next-",
      ),
    ]);
  for (const remove of [false, true])
    await expect(retireWith(world, oldCommit, remove)).rejects.toThrow(
      `the destroy plan would delete cloudflare_queue.runtime["worldReactions"] named clockgrove-clockgrove-test-world--staging--next-reactions, which commit ${oldCommit} did not deploy`,
    );
  expect(world.changes).toEqual([]);
  expect(world.tofu.size).toBe(8);
});

it("stops before any destroy when Cloudflare refuses the Worker delete, naming only the code", async () => {
  const world = fakeWorld();
  const fetch = world.fetch;
  world.fetch = async (input, init = {}) =>
    (init.method ?? "GET") === "DELETE" && new URL(input).pathname.includes("/workers/scripts/")
      ? new Response(
          JSON.stringify({ success: false, errors: [{ code: 10000, message: "token=abc123" }] }),
          { status: 403, headers: { "content-type": "application/json" } },
        )
      : fetch(input, init);
  const failure = retireWith(world, oldCommit, true);
  await expect(failure).rejects.toThrow(
    "Cloudflare DELETE workers/scripts/… refused (HTTP 403, codes 10000)",
  );
  await expect(failure).rejects.not.toThrow(/abc123|0123456789abcdef/u);
  expect(world.changes).not.toContain("tofu destroy");
});

it("retires a deployment from before the world scope by its own names and state", async () => {
  const world = fakeWorld("clockgrove-staging-", "staging/");
  world.tofu.set("cloudflare_ruleset.rate_limit[0]", ["ruleset", "clockgrove-staging-rate-limit"]);
  const dry = await retireWith(world, preWorldCommit, false);
  expect(dry[0]).toBe(
    "newest state backup: clockgrove-staging-state/staging/backups/2026-11-11T08-00-00-000Z-routing-659aa0e00000.tfstate",
  );
  expect(dry).toContain("Worker: clockgrove-staging-runtime");
  expect(dry).toContain(
    "OpenTofu destroys: cloudflare_ruleset.rate_limit[0] (clockgrove-staging-rate-limit)",
  );
  expect(world.plan).toEqual({ key: "staging/terraform.tfstate", world: false });
  expect(world.changes).toEqual([]);
  const lines = await retireWith(world, preWorldCommit, true);
  expect(world.changes.at(-1)).toBe("tofu destroy");
  expect([...world.scripts]).toEqual(["another-worker"]);
  expect([...world.buckets.keys()]).toEqual(["clockgrove-staging-state"]);
  expect(lines.at(-1)).toBe(
    `retired staging from ${preWorldCommit}: no name from it remains but the metrics dataset clockgrove-staging-metrics`,
  );
});

it("refuses a name before the world scope holding `--`, as a world's names do", async () => {
  const world = fakeWorld("clockgrove-staging-", "staging/");
  await expect(retireWith(world, preWorldForeignCommit, true)).rejects.toThrow(
    `commit ${preWorldForeignCommit} names clockgrove-staging-x--staging--agent-job outside staging's names before the world scope, prefix clockgrove-staging- without \`--\`; refused`,
  );
  expect(world.requests).toBe(0);
});

const route = "cloudflare_workers_route.runtime[0]";
// What the Cloudflare provider reports on deleting a route that went with its Worker.
const routeGone =
  'DELETE "https://api.cloudflare.com/client/v4/zones/z/workers/routes/r": 404 Not Found {"success":false,"errors":[{"code":10009,"message":"The route you are trying to access does not exist."}]}';

it("drops a reviewed delete Cloudflare answers with 404 from state and completes the destroy", async () => {
  const world = fakeWorld();
  world.failing = { address: route, detail: routeGone };
  const lines = await retireWith(world, oldCommit, true);
  expect(world.changes.slice(-3)).toEqual([
    `tofu destroy failed at ${route}`,
    `state rm ${route}`,
    "tofu destroy",
  ]);
  expect(lines).toContain(`OpenTofu destroy apply: ${route} is already gone (HTTP 404)`);
  expect(lines.at(-1)).toBe(
    `retired staging from ${oldCommit}: no name from it remains but the metrics dataset clockgrove-clockgrove-test-world--staging--metrics`,
  );
});

it("resumes a retire before the world scope that destroyed the buckets, only with proof", async () => {
  const world = fakeWorld("clockgrove-staging-", "staging/");
  // The commit's own deploy wrote the newest backup, holding the whole deployment.
  const commitBackup = `staging/backups/2026-11-12T08-00-00-000Z-routing-${preWorldCommit.slice(0, 12)}.tfstate`;
  world.state.set(commitBackup, rawState(world.tofu));
  // The destroy stops after the buckets, at another error than a 404.
  world.failing = { address: route, detail: "status 500" };
  await expect(retireWith(world, preWorldCommit, true)).rejects.toThrow(
    "OpenTofu destroy apply failed",
  );
  expect([...world.tofu.keys()]).toEqual([route]);
  expect([...world.buckets.keys()]).toEqual(["clockgrove-staging-state"]);
  world.failing = undefined;
  const refused = `the state of staging (before the world scope) holds no bucket clockgrove-staging-artifacts, clockgrove-staging-assets, clockgrove-staging-backups of commit ${preWorldCommit}`;
  // Not resumed: a bucket of the commit's names is still in Cloudflare.
  world.buckets.set("clockgrove-staging-assets", new Set());
  await expect(retireWith(world, preWorldCommit, true)).rejects.toThrow(refused);
  world.buckets.delete("clockgrove-staging-assets");
  // Not resumed: the state holds a resource the backup does not.
  world.tofu.set("cloudflare_ruleset.rate_limit[0]", ["ruleset", "clockgrove-staging-rate-limit"]);
  await expect(retireWith(world, preWorldCommit, true)).rejects.toThrow(refused);
  world.tofu.delete("cloudflare_ruleset.rate_limit[0]");
  // Not resumed: the newest backup is another commit's deploy's.
  const later = "staging/backups/2026-11-13T08-00-00-000Z-routing-0bb0e0000000.tfstate";
  world.state.set(later, world.state.get(commitBackup));
  await expect(retireWith(world, preWorldCommit, true)).rejects.toThrow(refused);
  world.state.delete(later);
  // Not resumed: the commit's backup never held its buckets.
  const held = world.state.get(commitBackup);
  world.state.set(
    commitBackup,
    rawState(new Map([[route, ["route", "clockgrove-staging-runtime"]]])),
  );
  await expect(retireWith(world, preWorldCommit, true)).rejects.toThrow(refused);
  world.state.set(commitBackup, held);
  expect(world.changes.at(-1)).toBe(`tofu destroy failed at ${route}`);
  const lines = await retireWith(world, preWorldCommit, true);
  expect(lines).toContain(
    `resuming: this retire already destroyed bucket clockgrove-staging-artifacts, clockgrove-staging-assets, clockgrove-staging-backups; the state holds only what backup ${commitBackup} held`,
  );
  expect(lines).toContain(`OpenTofu destroys: ${route} (clockgrove-staging-runtime)`);
  expect(world.changes.at(-1)).toBe("tofu destroy");
  expect(world.tofu.size).toBe(0);
  expect(lines.at(-1)).toBe(
    `retired staging from ${preWorldCommit}: no name from it remains but the metrics dataset clockgrove-staging-metrics`,
  );
});
