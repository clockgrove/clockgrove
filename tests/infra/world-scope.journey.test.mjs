// Everything a deploy owns is unique to its (world, environment) pair: the state, lock and backup
// keys, and every resource name. Two worlds share one account, one state bucket and the environment
// name `staging` here; the fixture world is one, `harbour.world` the other.
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { nameLimit, worldEnvironmentSchema } from "../../infra/environment-schema.ts";
import { hasSecretShape } from "../../scripts/check-secrets.mjs";
import {
  deployScope,
  scopeVars,
  stateBackend,
  stateWorkspace,
} from "../../scripts/ci/deployment-authority.mjs";
import { root } from "../../scripts/ci/evidence.mjs";
import { stateKeys } from "../../scripts/ci/state-store.mjs";
import { commitNames, shownName } from "../../scripts/infra-retire.mjs";
import { main as infraState } from "../../scripts/infra-state.mjs";
import {
  gatewayPrefix,
  readWorld,
  readWorldEnvironment,
  resourcePrefix,
  worldIdOf,
  worldSlug,
} from "../../scripts/world/repository.mjs";

const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const mainTf = await readFile(path.join(root, "infra/opentofu/main.tf"), "utf8");
const env = {
  INFRA_STATE_BUCKET: "shared-state",
  INFRA_STATE_ACCESS_KEY_ID: "placeholder",
  INFRA_STATE_SECRET_ACCESS_KEY: "placeholder",
};
const temporaries = [];
afterAll(() => Promise.all(temporaries.map((dir) => rm(dir, { recursive: true, force: true }))));

// A world repository outside the checkout holding the fixture world's staging inputs under its own
// id, its names carrying its own slug.
async function worldRepository(id) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "clockgrove-scope-"));
  temporaries.push(dir);
  await cp(path.join(root, "worlds/fixture/deploy"), path.join(dir, "deploy"), {
    recursive: true,
    filter: (source) => !/development/u.test(path.basename(source)),
  });
  for (const file of ["deploy/environments/staging.json", "deploy/wrangler/staging.json"]) {
    const text = await readFile(path.join(dir, file), "utf8");
    // Outside the checkout the file names no `main`; the deploy sets it to Clockgrove's entry.
    const { main: _main, ...json } = JSON.parse(
      text
        .replaceAll(
          "clockgrove-clockgrove-test-world--staging--",
          resourcePrefix(worldSlug(id), "staging"),
        )
        .replaceAll(
          "clockgrove-clockgrove-test-world_staging_",
          gatewayPrefix(worldSlug(id), "staging"),
        ),
    );
    await writeFile(path.join(dir, file), JSON.stringify(json));
  }
  await writeFile(path.join(dir, "manifest.json"), JSON.stringify({ id, version: "1.0.0" }));
  await writeFile(path.join(dir, "CLOCKGROVE_COMMIT"), `${head}\n`);
  return dir;
}

let a;
let b;
beforeAll(async () => {
  a = await readWorld(await worldRepository("clockgrove.test-world"));
  b = await readWorld(await worldRepository("harbour.world"));
});

// Every name the pair's deploy creates in the account: declared resources, the Worker and its
// workflows, and the names OpenTofu derives from the prefix.
async function ownedNames(world) {
  const { config, wrangler } = await readWorldEnvironment(world, "staging");
  return commitNames(config, wrangler, mainTf, deployScope(world, "staging"));
}

describe("world slug", () => {
  // Ids the pack SDK accepts (packages/world-pack-sdk/src/validation/shape.ts, IDENTITY) that a
  // `.`-to-`-` mapping would merge.
  const ids = [
    "clockgrove.test-world",
    "clockgrove-test.world",
    "clockgrove.test.world",
    "acme.blue-sea",
    "acme.blue.sea",
    "acme-blue.sea",
    "acme.red--fox",
    "acme.red-.fox",
    "acme-.red-fox",
    "acme.0x",
    "acme.x0",
    "a0.b",
    "a.0b",
    "acme.harbour",
    "acme.harbour-blue",
  ];

  it("keeps a plain id's words and is one-to-one with every id the pack SDK accepts", () => {
    expect(worldSlug("clockgrove.test-world")).toBe("clockgrove-test-world");
    expect(worldSlug("harbour.world")).toBe("harbour-world");
    expect(worldSlug("acme.blue-sea")).toBe("acme-blue-sea");
    expect(worldSlug("acme.blue.sea")).toBe("0acme-blue-sea");
    expect(worldSlug("acme.red--fox")).toBe("0acme-red0x0xfox");
    const slugs = ids.map(worldSlug);
    expect(new Set(slugs).size).toBe(ids.length);
    for (const [index, slug] of slugs.entries()) {
      expect(worldIdOf(slug)).toBe(ids[index]);
      expect(slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    }
  });

  it("refuses an id the pack SDK refuses, without quoting it", () => {
    for (const id of [
      "Clockgrove.World",
      "a..b",
      "1world.x",
      "a/b",
      "world",
      "harbour_world",
      "",
      undefined,
    ])
      expect(() => worldSlug(id)).toThrow(
        /^manifest\.json's id is not a world id the pack SDK accepts; its value is withheld$/u,
      );
  });
});

// A credential-shaped value the pack SDK's id shape and the resource-name shape both admit, built at
// run time.
const pasted = ["sk", "proj", "abcdefghijklmnopqrstuvwx"].join("-");

describe("a name a message may print", () => {
  it("withholds a secret-shaped value shaped as a resource name, and shows an ordinary name", () => {
    expect(hasSecretShape(pasted)).toBe(true);
    expect(shownName(pasted)).toBe("a value that is not a resource name (withheld)");
    const runtime = "clockgrove-clockgrove-test-world--staging--runtime";
    expect(hasSecretShape(runtime)).toBe(false);
    expect(shownName(runtime)).toBe(runtime);
  });
});

describe("a world's manifest metadata", () => {
  it("is screened before any message or report names it, and never quoted", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "clockgrove-scope-"));
    temporaries.push(dir);
    await writeFile(path.join(dir, "CLOCKGROVE_COMMIT"), `${"0".repeat(40)}\n`);
    for (const manifest of [
      { id: `acme.${pasted}`, version: "1.0.0" },
      { id: "acme.world", version: pasted },
      { id: "acme.world", version: 1 },
    ]) {
      await writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest));
      const error = await readWorld(dir).then(
        () => undefined,
        (caught) => caught,
      );
      expect(error?.message).toMatch(/^manifest\.json's (?:id|version)/u);
      expect(error.message).not.toContain(pasted);
    }
  });
});

describe("the (world, environment) boundary", () => {
  it("gives two pairs that would read alike disjoint prefixes, neither beginning the other", () => {
    const pairs = [
      ["acme.harbour", "blue-staging"],
      ["acme.harbour-blue", "staging"],
      ["acme.harbour", "blue"],
      ["acme.harbour-blue-staging", "x"],
      ["acme.blue-sea", "staging"],
      ["acme.blue.sea", "staging"],
    ];
    const prefixes = pairs.map(([id, environment]) => resourcePrefix(worldSlug(id), environment));
    expect(prefixes[0]).toBe("clockgrove-acme-harbour--blue-staging--");
    expect(prefixes[1]).toBe("clockgrove-acme-harbour-blue--staging--");
    for (const [i, one] of prefixes.entries())
      for (const [j, other] of prefixes.entries())
        if (i !== j) expect([one, other, other.startsWith(one)]).toEqual([one, other, false]);
  });

  it("refuses a world environment name holding `--` or ending in `-`", async () => {
    for (const name of ["blue--staging", "staging-"])
      await expect(readWorldEnvironment(a, name)).rejects.toThrow(/no world environment name/u);
  });
});

describe("two worlds with one environment name in one account and bucket", () => {
  it("resolve to disjoint state keys and disjoint resource names", async () => {
    const keys = [a, b].map((world) => stateKeys(world.slug, "staging"));
    expect(keys[0].state).toBe("clockgrove-test-world/staging/terraform.tfstate");
    expect(keys[1].state).toBe("harbour-world/staging/terraform.tfstate");
    const all = keys.flatMap(Object.values);
    expect(new Set(all).size).toBe(all.length);
    for (const key of Object.values(keys[0]))
      for (const other of Object.values(keys[1])) {
        expect(key.startsWith(other)).toBe(false);
        expect(other.startsWith(key)).toBe(false);
      }
    const [namesA, namesB] = await Promise.all([ownedNames(a), ownedNames(b)]);
    expect(namesA).toContain("clockgrove-clockgrove-test-world--staging--rate-limit");
    expect(namesB).toContain("clockgrove-harbour-world--staging--runtime");
    expect(namesA.filter((name) => namesB.includes(name))).toEqual([]);
    for (const name of [...namesA, ...namesB])
      expect([name, name.length <= nameLimit]).toEqual([name, true]);
  });

  it("refuses a world's names under another world's prefix", async () => {
    const { config } = await readWorldEnvironment(a, "staging");
    expect(worldEnvironmentSchema("clockgrove-test-world").safeParse(config).success).toBe(true);
    const result = worldEnvironmentSchema("harbour-world").safeParse(config);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toMatch(
      /canonical environment prefix clockgrove-harbour-world--staging--/u,
    );
  });

  it("gives the AI Gateway an id Cloudflare accepts, under the pair's own gateway prefix", async () => {
    // Cloudflare's AI Gateway id pattern and length (its API schema, `POST .../ai-gateway/gateways`).
    const cloudflareGatewayId = /^[a-z0-9_]+(?:-[a-z0-9_]+)*$/u;
    const ids = [];
    for (const world of [a, b])
      ids.push((await readWorldEnvironment(world, "staging")).config.resources.aiGateway);
    for (const environment of ["staging", "development"])
      ids.push(
        JSON.parse(
          await readFile(
            path.join(root, `worlds/fixture/deploy/environments/${environment}.json`),
            "utf8",
          ),
        ).resources.aiGateway,
      );
    expect(ids).toEqual([
      "clockgrove-clockgrove-test-world_staging_models",
      "clockgrove-harbour-world_staging_models",
      "clockgrove-clockgrove-test-world_staging_models",
      "clockgrove-clockgrove-test-world_development_models",
    ]);
    for (const id of ids)
      expect([id, cloudflareGatewayId.test(id), id.length <= 64]).toEqual([id, true, true]);
    const { config } = await readWorldEnvironment(a, "staging");
    const schema = worldEnvironmentSchema("clockgrove-test-world");
    for (const [id, message] of [
      // The id #1286 first gave it, which Cloudflare refused (code 7001, "not valid ID format").
      ["clockgrove-clockgrove-test-world--staging--models", /not an AI Gateway id/u],
      [
        "clockgrove-harbour-world_staging_models",
        /canonical gateway prefix clockgrove-clockgrove-test-world_staging_/u,
      ],
    ]) {
      const manifest = structuredClone(config);
      manifest.resources.aiGateway = id;
      const result = schema.safeParse(manifest);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toMatch(message);
    }
  });

  it("holds every resource name to the prefix: the region literal is the database region's alone", async () => {
    const { config } = await readWorldEnvironment(a, "staging");
    const schema = worldEnvironmentSchema("clockgrove-test-world");
    for (const change of [
      (manifest) => {
        manifest.resources.worker = "aws-us-west-2";
      },
      (manifest) => {
        manifest.resources.buckets.assets = "aws-us-west-2";
      },
      (manifest) => {
        manifest.resources.database.project = "clockgrove_runtime";
      },
    ]) {
      const manifest = structuredClone(config);
      change(manifest);
      const result = schema.safeParse(manifest);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).toMatch(/canonical environment prefix/u);
    }
  });

  it("refuses a Wrangler file whose Worker, binding or workflow is not the environment's", async () => {
    const file = path.join(a.directory, "deploy/wrangler/staging.json");
    const original = await readFile(file, "utf8");
    const other = resourcePrefix(b.slug, "staging");
    try {
      for (const change of [
        (wrangler) => {
          wrangler.name = `${other}runtime`;
        },
        (wrangler) => {
          wrangler.workflows[0].name = `${other}provisioning`;
        },
        (wrangler) => {
          wrangler.r2_buckets[0].bucket_name = `${other}artifacts`;
        },
        (wrangler) => {
          wrangler.queues.producers[0].queue = `${other}reactions`;
        },
        (wrangler) => {
          wrangler.workflows[0].name = `${wrangler.workflows[0].name}-${"x".repeat(20)}`;
        },
      ]) {
        const wrangler = JSON.parse(original);
        change(wrangler);
        await writeFile(file, JSON.stringify(wrangler));
        await expect(readWorldEnvironment(a, "staging")).rejects.toThrow();
      }
    } finally {
      await writeFile(file, original);
    }
    await expect(readWorldEnvironment(a, "staging")).resolves.toBeTruthy();
  });

  it("withholds a secret-shaped workflow or binding name from the Wrangler file's refusal", async () => {
    const file = path.join(a.directory, "deploy/wrangler/staging.json");
    const original = await readFile(file, "utf8");
    try {
      for (const change of [
        (wrangler) => {
          wrangler.workflows[0].name = `${resourcePrefix(a.slug, "staging")}${pasted}`;
        },
        (wrangler) => {
          wrangler.workflows[0].binding = pasted;
          wrangler.workflows[0].script_name = "another-worker";
        },
      ]) {
        const wrangler = JSON.parse(original);
        change(wrangler);
        await writeFile(file, JSON.stringify(wrangler));
        const error = await readWorldEnvironment(a, "staging").catch((caught) => caught);
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toMatch(/withheld/u);
        expect(error.message).not.toContain(pasted);
      }
    } finally {
      await writeFile(file, original);
    }
  });

  it("refuses an over-long (world, environment) pair with the limit named, never truncating", async () => {
    const staging = await readFile(
      path.join(root, "worlds/fixture/deploy/environments/staging.json"),
      "utf8",
    );
    const world = "a".repeat(40);
    const prefix = resourcePrefix(world, "staging");
    const manifest = JSON.parse(
      staging.replaceAll("clockgrove-clockgrove-test-world--staging--", prefix),
    );
    const result = worldEnvironmentSchema(world).safeParse(manifest);
    expect(result.success).toBe(false);
    const messages = result.error.issues.map(({ message }) => message);
    expect(messages).toContain(
      `${prefix}rate-limit is longer than 63 characters, Cloudflare's limit for Worker and R2 bucket names; choose a shorter environment name`,
    );
    expect(messages).toContain(
      "longer than 63 characters, Cloudflare's limit for Worker and R2 bucket names",
    );
  });
});

describe("deploying the same (world, environment) twice", () => {
  it("hands OpenTofu the same state, configuration and variables, so the second run plans no change", async () => {
    const { config } = await readWorldEnvironment(a, "staging");
    const runs = [];
    for (const _run of [1, 2]) {
      const scope = deployScope(a, "staging");
      const { temporary, work } = await stateWorkspace(scope, config, env);
      temporaries.push(temporary);
      runs.push({
        backend: await readFile(path.join(work, "backend.tf.json"), "utf8"),
        environment: await readFile(
          path.join(temporary, "infra/environments/staging.json"),
          "utf8",
        ),
        main: await readFile(path.join(work, "main.tf"), "utf8"),
        variables: scopeVars(scope),
        names: await ownedNames(a),
      });
    }
    expect(runs[1]).toEqual(runs[0]);
    expect(JSON.parse(runs[0].backend).terraform.backend.s3.key).toBe(
      "clockgrove-test-world/staging/terraform.tfstate",
    );
    expect(runs[0].variables).toEqual([
      "-var=environment=staging",
      "-var=world=clockgrove-test-world",
    ]);
    // The other world in the same bucket gets its own state object.
    expect(stateBackend(deployScope(b, "staging"), config, "shared-state")).not.toEqual(
      JSON.parse(runs[0].backend),
    );
  });
});

// An R2 bucket behind fetch: GET, conditional PUT, DELETE and ListObjectsV2, recording each key
// and list prefix every request names.
function fakeBucket(objects) {
  const held = new Map(Object.entries(objects).map(([key, body]) => [key, { body, etag: key }]));
  const touched = [];
  let version = 0;
  const fetcher = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const key = decodeURIComponent(url.pathname).split("/").slice(2).join("/");
    const headers = init.headers ?? {};
    if (!key) {
      const prefix = url.searchParams.get("prefix") ?? "";
      touched.push(prefix);
      const keys = [...held.keys()].filter((name) => name.startsWith(prefix)).sort();
      return new Response(
        `<ListBucketResult>${keys.map((name) => `<Key>${name}</Key>`).join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`,
      );
    }
    touched.push(key);
    const object = held.get(key);
    if (method === "GET")
      return object
        ? new Response(object.body, { headers: { etag: object.etag } })
        : new Response("", { status: 404 });
    if (method === "DELETE") {
      held.delete(key);
      return new Response(null, { status: 204 });
    }
    if (headers["if-none-match"] === "*" && object) return new Response("", { status: 412 });
    if (headers["if-match"] && object?.etag !== headers["if-match"])
      return new Response("", { status: 412 });
    held.set(key, { body: Buffer.from(init.body).toString("utf8"), etag: `v${++version}` });
    return new Response("", { status: 200 });
  };
  return { held, touched, fetcher };
}

describe("infra:state for one world", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("never reads or writes another world's keys in lock, unlock, backups or restore", async () => {
    const stale = JSON.stringify({
      ID: "stale-lock",
      Who: "runner@host",
      Created: "2026-12-01T00:00:00Z",
    });
    const objects = {};
    for (const world of [a, b]) {
      const keys = stateKeys(world.slug, "staging");
      objects[keys.state] = "{}";
      objects[keys.lock] = stale;
      objects[`${keys.backups}2026-12-01T00-00-00-000Z-routing-0123456789ab.tfstate`] = "{}";
    }
    const bucket = fakeBucket(objects);
    vi.stubGlobal("fetch", bucket.fetcher);
    const now = new Date("2026-12-02T00:00:00Z");
    const run = (...args) => infraState([...args, "--world", a.directory], env, now);
    const backup =
      "clockgrove-test-world/staging/backups/2026-12-01T00-00-00-000Z-routing-0123456789ab.tfstate";

    await expect(run("lock", "staging")).resolves.toMatch(
      /^state lock shared-state\/clockgrove-test-world\/staging\/terraform\.tfstate\.tflock held by runner/u,
    );
    await expect(run("unlock", "staging", "stale-lock")).resolves.toMatch(/^cleared /u);
    await expect(run("backups", "staging")).resolves.toBe(backup);
    await expect(run("restore", "staging", backup, "--replace")).resolves.toMatch(/^replaced /u);
    // A backup key of the other world is refused before any request.
    const theirs =
      "harbour-world/staging/backups/2026-12-01T00-00-00-000Z-routing-0123456789ab.tfstate";
    await expect(run("restore", "staging", theirs)).rejects.toThrow(/restore takes a backup key/u);

    expect(bucket.touched.length).toBeGreaterThan(0);
    expect(
      bucket.touched.filter((key) => !key.startsWith("clockgrove-test-world/staging/")),
    ).toEqual([]);
    // The other world's objects are as they were.
    for (const [key, body] of Object.entries(objects))
      if (key.startsWith("harbour-world/")) expect(bucket.held.get(key)?.body).toBe(body);
  });

  it("withholds a secret-shaped backup key and lock field from what it prints", async () => {
    const keys = stateKeys(a.slug, "staging");
    const ordinary = `${keys.backups}2026-12-01T00-00-00-000Z-routing-0123456789ab.tfstate`;
    const bucket = fakeBucket({
      [keys.state]: "{}",
      [keys.lock]: JSON.stringify({
        ID: pasted,
        Who: "runner@host",
        Created: "2026-12-01T00:00:00Z",
      }),
      [ordinary]: "{}",
      [`${keys.backups}${pasted}.tfstate`]: "{}",
    });
    vi.stubGlobal("fetch", bucket.fetcher);
    const run = (...args) =>
      infraState([...args, "--world", a.directory], env, new Date("2026-12-02T00:00:00Z"));
    const listed = await run("backups", "staging");
    expect(listed.split("\n")).toEqual([
      ordinary,
      "a value that is not a backup key of this pair (withheld)",
    ]);
    const lock = await run("lock", "staging");
    expect(lock).toMatch(/held by runner .*lock ID \(withheld\)$/u);
    for (const printed of [listed, lock]) expect(printed).not.toContain(pasted);
    await expect(run("restore", "staging", `${keys.backups}${pasted}x.tfstate`)).rejects.toThrow(
      /^no backup a value that is not a backup key of this pair \(withheld\)$/u,
    );
  });

  it("withholds a secret-shaped key from a refused state bucket request", async () => {
    const keys = stateKeys(a.slug, "staging");
    const bucket = fakeBucket({ [keys.state]: "{}", [`${keys.backups}${pasted}.tfstate`]: "{}" });
    // The bucket refuses the read of that one object.
    vi.stubGlobal("fetch", async (input, init) =>
      decodeURIComponent(new URL(input).pathname).includes(pasted)
        ? new Response("", { status: 403 })
        : bucket.fetcher(input, init),
    );
    const error = await infraState(
      ["restore", "staging", `${keys.backups}${pasted}.tfstate`, "--world", a.directory],
      env,
      new Date("2026-12-02T00:00:00Z"),
    ).catch((caught) => caught);
    expect(error.message).toBe("state bucket read of (withheld) failed (HTTP 403)");
  });
});
