// `pnpm infra:retire` against a fake Cloudflare, Neon, state bucket and GitHub, with fake `tofu` and
// `wrangler` processes, retiring staging as a commit with the old `rw-` names deployed it.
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

// A repository whose commits hold today's fixture-world staging environment and infra/ under the old
// names, then another account.
beforeAll(async () => {
  repository = await mkdtemp(path.join(os.tmpdir(), "clockgrove-retire-test-"));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", ...args], {
      cwd: repository,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  const old = (file) =>
    readFile(path.join(root, file), "utf8").then((text) =>
      text
        .replaceAll("clockgrove-clockgrove-test-world-staging-", "rw-staging-")
        .replaceAll('"${local.prefix}-', '"rw-${var.environment}-'),
    );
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
  git("add", ".");
  git("commit", "-qm", "old names");
  oldCommit = git("rev-parse", "HEAD");
  const manifest = path.join(repository, "worlds/fixture/deploy/environments/staging.json");
  await writeFile(manifest, (await readFile(manifest, "utf8")).replace(account, "1".repeat(32)));
  git("commit", "-qam", "another account");
  otherAccountCommit = git("rev-parse", "HEAD");
});
afterAll(() => rm(repository, { recursive: true, force: true }));

// The attribute holding each kind's name in a planned delete's prior state.
const nameField = { queue: "queue_name", route: "script" };

// The old deployment, as the two providers and the state bucket hold it, and every change made.
function fakeWorld() {
  const world = {
    scripts: new Set(["rw-staging-runtime", "another-worker"]),
    workflows: new Set(["rw-staging-ingestion", "rw-staging-agent-job"]),
    buckets: new Map([
      ["rw-staging-artifacts", new Set(["runs/1.json", "runs/2.json"])],
      ["rw-staging-assets", new Set(["pack/map.png"])],
      ["rw-staging-backups", new Set()],
      ["clockgrove-staging-state", new Set()],
    ]),
    // What OpenTofu owns, by address and name.
    tofu: new Map([
      ['cloudflare_queue.runtime["worldReactions"]', ["queue", "rw-staging-reactions"]],
      ['cloudflare_r2_bucket.artifacts["artifacts"]', ["bucket", "rw-staging-artifacts"]],
      ['cloudflare_r2_bucket.artifacts["assets"]', ["bucket", "rw-staging-assets"]],
      ['cloudflare_r2_bucket.artifacts["backups"]', ["bucket", "rw-staging-backups"]],
      ["cloudflare_hyperdrive_config.world[0]", ["hyperdrive", "rw-staging-postgres"]],
      ["cloudflare_ruleset.waf[0]", ["ruleset", "rw-staging-waf"]],
      ["cloudflare_workers_route.runtime[0]", ["route", "rw-staging-runtime"]],
      ["neon_project.world[0]", ["neon", "rw-staging-postgres"]],
    ]),
    state: new Map([
      ["clockgrove-test-world/staging/terraform.tfstate", "{}"],
      [
        "clockgrove-test-world/staging/backups/2026-11-10T08-00-00-000Z-routing-0aa0e0000000.tfstate",
        "{}",
      ],
      [backup, "{}"],
    ]),
    // Queues the Worker consumes: Cloudflare refuses to delete it until none is left.
    consumers: new Set(["rw-staging-reactions"]),
    runs: [],
    requests: 0,
    changes: [],
    lifted: undefined,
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
      if (key) return world.state.has(key) ? new Response(world.state.get(key)) : json({}, 404);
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
    const route = url.pathname.replace(/^\/client\/v4\/(?:accounts|zones)\/[^/]+\//u, "");
    if (Number(url.searchParams.get("page") ?? 1) > 1) return listed([]);
    const objects = /^r2\/buckets\/([^/]+)\/objects\/?(.*)$/u.exec(route);
    if (method === "DELETE" && route.startsWith("queues/")) {
      world.consumers.delete(route.split("/")[1].replace(/^q-/u, ""));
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
          ? [{ consumer_id: "c-1", script: "rw-staging-runtime", type: "worker" }]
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
  // `tofu` and `wrangler`: a destroy fails, as the providers do, on a bucket still holding objects
  // or a queue the Worker still consumes.
  world.run = async (executable, args, { cwd }) => {
    const done = (stdout = "") => ({
      status: 0,
      signal: null,
      stdout,
      stderr: "",
    });
    if (path.basename(executable) === "wrangler") {
      if (world.consumers.size)
        return {
          ...done(),
          status: 1,
          stderr:
            "✘ [ERROR] A request to the Cloudflare API failed.\n\n  Cannot delete this Worker as it is a consumer for a Queue. [code: 10064]\n",
        };
      const config = JSON.parse(await readFile(args[args.indexOf("--config") + 1], "utf8"));
      world.scripts.delete(config.name);
      world.changes.push(`wrangler delete ${config.name}`);
      return done();
    }
    const [command] = args;
    if (command === "plan") {
      const main = await readFile(path.join(cwd, "main.tf"), "utf8");
      const backend = JSON.parse(await readFile(path.join(cwd, "backend.tf.json"), "utf8"));
      world.lifted = !main.includes("prevent_destroy") && backend.terraform.backend.s3.bucket;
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
    if (command === "apply") {
      if (
        world.scripts.has("rw-staging-runtime") ||
        owned("bucket").some((name) => world.buckets.get(name).size)
      )
        return { ...done(), status: 1 };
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
    "Worker: rw-staging-runtime",
    "Queue consumer: rw-staging-reactions -> rw-staging-runtime",
    "Workflow: rw-staging-ingestion",
    "Workflow: rw-staging-agent-job",
    "bucket rw-staging-artifacts: 2 objects",
    "  object rw-staging-artifacts/runs/1.json",
    "  object rw-staging-artifacts/runs/2.json",
    "bucket rw-staging-assets: 1 objects",
    "  object rw-staging-assets/pack/map.png",
    "bucket rw-staging-backups: 0 objects",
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
    expect(lines).toContain("Worker: rw-staging-runtime");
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
    "queues/q-rw-staging-reactions/consumers/c-1",
    "wrangler delete rw-staging-runtime",
    "workflows/rw-staging-ingestion",
    "workflows/rw-staging-agent-job",
    "empty rw-staging-artifacts/runs/1.json",
    "empty rw-staging-artifacts/runs/2.json",
    "empty rw-staging-assets/pack/map.png",
    "tofu destroy",
  ]);
  expect([...world.scripts]).toEqual(["another-worker"]);
  expect([...world.buckets.keys()]).toEqual(["clockgrove-staging-state"]);
  expect([...world.state.keys()]).toContain(backup);
  expect(lines.at(-1)).toBe(
    `retired staging from ${oldCommit}: no name from it remains but the metrics dataset rw-staging-metrics`,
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

it("refuses a destroy plan of another deployment than the commit's", async () => {
  const world = fakeWorld();
  // The state now holds the deployment under the clockgrove- names, made after the old one retired.
  world.scripts.delete("rw-staging-runtime");
  for (const [address, [kind, name]] of world.tofu)
    world.tofu.set(address, [
      kind,
      name.replace("rw-staging-", "clockgrove-clockgrove-test-world-staging-"),
    ]);
  for (const remove of [false, true])
    await expect(retireWith(world, oldCommit, remove)).rejects.toThrow(
      `the destroy plan would delete cloudflare_queue.runtime["worldReactions"] named clockgrove-clockgrove-test-world-staging-reactions, which commit ${oldCommit} did not deploy`,
    );
  expect(world.changes).toEqual([]);
  expect(world.tofu.size).toBe(8);
});

it("names Wrangler's error when the Worker delete fails, with secrets redacted", async () => {
  const world = fakeWorld();
  const run = world.run;
  world.run = async (executable, args, options) =>
    path.basename(executable) === "wrangler"
      ? {
          status: 1,
          signal: null,
          stdout: "",
          stderr: [
            "✘ [ERROR] A request to the Cloudflare API (/accounts/0123456789abcdef0123456789abcdef/workers/scripts/rw-staging-runtime) failed.",
            "",
            "  This Worker is still bound by another resource. token=abc123 [code: 10064]",
          ].join("\n"),
        }
      : run(executable, args, options);
  const failure = retireWith(world, oldCommit, true);
  await expect(failure).rejects.toThrow(
    /Wrangler delete rw-staging-runtime failed; .*still bound by another resource\. token=<redacted> \[code: 10064\]/u,
  );
  await expect(failure).rejects.not.toThrow(/0123456789abcdef0123456789abcdef|abc123/u);
  expect(world.changes).not.toContain("tofu destroy");
});

it("names how Wrangler ended when it printed no [ERROR] line", async () => {
  const world = fakeWorld();
  const run = world.run;
  world.run = async (executable, args, options) =>
    path.basename(executable) === "wrangler"
      ? {
          status: 1,
          signal: null,
          stdout: "",
          stderr: "Unknown argument: force secret=hunter2hunter2\n",
        }
      : run(executable, args, options);
  await expect(retireWith(world, oldCommit, true)).rejects.toThrow(
    "Wrangler delete rw-staging-runtime failed; exit 1, Unknown argument: force secret=<redacted>",
  );
  world.run = async (executable, args, options) =>
    path.basename(executable) === "wrangler"
      ? {
          status: null,
          signal: null,
          error: Object.assign(new Error("spawn"), { code: "ENOENT" }),
          stdout: "",
          stderr: "",
        }
      : run(executable, args, options);
  await expect(retireWith(world, oldCommit, true)).rejects.toThrow(
    "Wrangler delete rw-staging-runtime failed; ENOENT, no output",
  );
  expect(world.changes).not.toContain("tofu destroy");
});
