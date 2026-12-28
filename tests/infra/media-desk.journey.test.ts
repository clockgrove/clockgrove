import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { deskRequest, MediaDesk } from "../../apps/media-desk/cloudflare/desk-worker.mjs";
import { MIN_CHECK_MICROUSD, readConfig } from "../../apps/media-desk/src/main.ts";
import { DEFAULT_READER } from "../../apps/media-desk/src/ports.ts";
import { declaredSecrets, readJson } from "../../infra/check-configuration.mjs";
import {
  mediaDeskDefaultReader,
  mediaDeskMinCheckMicrousd,
  secretSchema,
  worldEnvironmentSchema,
} from "../../infra/environment-schema.ts";
import {
  mediaDeskAddresses,
  mediaDeskVars,
  resourceAddresses,
  verifyPlan,
} from "../../scripts/ci/deployment-authority.mjs";
import {
  assertContainerAccess,
  mediaDeskDeployment,
  mediaDeskPlan,
  mediaDeskPreflight,
  removeMediaDesk,
  removesMediaDesk,
  seedJwk,
} from "../../scripts/ci/media-desk-deploy.mjs";
import { environmentRefusal } from "../../scripts/world-deploy.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const slug = "clockgrove-test-world";
const schema = worldEnvironmentSchema(slug);
const world = { id: "clockgrove.test-world", slug };
const fixture = () => readJson(root, "worlds/fixture/deploy/environments/development.json");
const deskWorkerName = "clockgrove-clockgrove-test-world--development--media-desk";
const bucket = "clockgrove-clockgrove-test-world--development--media";
const route = (model: string) => ({ model, maxMicrousd: 50_000 });
const making = {
  painter: route("openai/gpt-image-2.6-sunburst"),
  sound: route("elevenlabs/eleven-text-to-sound-v3"),
  reader: { maxMicrousd: 5_000 },
};
const uploads = {
  rekognitionRegion: "us-west-2",
  describeModel: "claude-haiku-5-5",
  describePrice: { inputMicrousdPerToken: 1, outputMicrousdPerToken: 5 },
  transcribeModel: "deepgram/nova-3",
  transcribeBilling: { kind: "duration", microusdPerMinute: 6000 },
  judgeModel: "anthropic/claude-haiku-5.5",
  judgePriceUsdPerMtok: { input: 1, output: 5 },
};
// `null` leaves the bucket out.
const withDesk = async (mediaDesk: unknown, name: string | null = bucket) => {
  const base = await fixture();
  return {
    ...base,
    ...(mediaDesk === undefined ? {} : { mediaDesk }),
    resources: {
      ...base.resources,
      buckets: { ...base.resources.buckets, ...(name === null ? {} : { mediaDesk: name }) },
    },
  };
};
const refusal = async (manifest: Promise<unknown>) => {
  const parsed = schema.safeParse(await manifest);
  expect(parsed.success).toBe(false);
  return environmentRefusal(parsed.error)?.message;
};
// Stand-in secrets, each made from its own name, so any leak is visible by name.
const secretValue = (name: string) => `value-of-${name.toLowerCase()}-0123456789`;
const allSecrets = [
  "MEDIA_DESK_OWNER_TOKEN",
  "MEDIA_DESK_STORE_ACCESS_KEY_ID",
  "MEDIA_DESK_STORE_SECRET_ACCESS_KEY",
  "MEDIA_DESK_AI_GATEWAY_API_KEY",
  "MEDIA_DESK_AWS_ACCESS_KEY_ID",
  "MEDIA_DESK_AWS_SECRET_ACCESS_KEY",
  "MEDIA_DESK_ANTHROPIC_API_KEY",
];
const env = Object.fromEntries(allSecrets.map((name) => [name, secretValue(name)]));
const declared = secretSchema.parse({
  environment: "development",
  secrets: allSecrets.map((name) => ({ name, consumer: "media-desk" })),
});
const seeds = {
  world: Buffer.alloc(32, 1).toString("base64"),
  desk: Buffer.alloc(32, 2).toString("base64"),
};
const deploy = (config: unknown) =>
  mediaDeskDeployment({
    config,
    world,
    environment: "development",
    seeds,
    env,
    placement: { region: "aws:us-west-2" },
    root,
  });
const mainTf = await readFile(path.join(root, "infra/opentofu/main.tf"), "utf8");
const resource = (header: string) => {
  const from = mainTf.slice(mainTf.indexOf(header));
  return from.slice(0, from.indexOf("\n}\n"));
};

describe("each part asks only for the settings and secrets it uses", () => {
  it("drawn pictures alone need no provider, check, bucket or budget", async () => {
    const config = schema.parse(await withDesk({ parts: ["pictures"] }, null));
    expect(
      Object.keys(declaredSecrets(config)).filter((name) => name.startsWith("MEDIA_DESK")),
    ).toEqual(["MEDIA_DESK_OWNER_TOKEN"]);
    const desk = JSON.parse(deploy(config).secrets.MEDIA_DESK_CONTAINER_ENV);
    expect(Object.keys(desk).sort()).toEqual([
      "MEDIA_DESK_OWNER_TOKEN",
      "MEDIA_DESK_PARTS",
      "MEDIA_DESK_PORT",
      "MEDIA_DESK_PRIVATE_JWK",
      "MEDIA_DESK_WORLD",
      "MEDIA_DESK_WORLD_PUBLIC_JWK",
    ]);
  });

  it("making asks for the store, its key, the gateway key and a budget; uploads add every check", async () => {
    const madeOnly = schema.parse(
      await withDesk({ parts: ["pictures", "making"], budgetMicrousd: 5_000_000, making }),
    );
    expect(mediaDeskPreflight(madeOnly, declared, {})).toEqual([
      "MEDIA_DESK_OWNER_TOKEN: missing from the deploy's environment (pictures, making)",
      "MEDIA_DESK_STORE_ACCESS_KEY_ID: missing from the deploy's environment (making)",
      "MEDIA_DESK_STORE_SECRET_ACCESS_KEY: missing from the deploy's environment (making)",
      "MEDIA_DESK_AI_GATEWAY_API_KEY: missing from the deploy's environment (making)",
    ]);
    const desk = JSON.parse(deploy(madeOnly).secrets.MEDIA_DESK_CONTAINER_ENV);
    expect(desk).toMatchObject({
      MEDIA_DESK_PARTS: "pictures,making",
      MEDIA_DESK_BUDGET_MICROUSD: "5000000",
      MEDIA_DESK_MAKING: JSON.stringify(making),
      AI_GATEWAY_API_KEY: env.MEDIA_DESK_AI_GATEWAY_API_KEY,
      MEDIA_DESK_KEEP_URI: `s3://${bucket}/kept?endpoint=https://${madeOnly.safeIds.cloudflareAccountId}.r2.cloudflarestorage.com&region=auto`,
    });
    for (const name of ["AWS_ACCESS_KEY_ID", "ANTHROPIC_API_KEY", "MEDIA_DESK_HOLD_URI"])
      expect(desk).not.toHaveProperty(name);
    const all = schema.parse(
      await withDesk({ parts: ["uploads", "making"], budgetMicrousd: 1, making, uploads }),
    );
    expect(
      Object.keys(declaredSecrets(all)).filter((name) => name.startsWith("MEDIA_DESK")),
    ).toEqual(allSecrets);
    expect(JSON.parse(deploy(all).secrets.MEDIA_DESK_CONTAINER_ENV)).toMatchObject({
      MEDIA_DESK_HOLD_URI: expect.stringMatching(new RegExp(`^s3://${bucket}/hold\\?`, "u")),
      AWS_REGION: "us-west-2",
      AWS_SECRET_ACCESS_KEY: env.MEDIA_DESK_AWS_SECRET_ACCESS_KEY,
      MEDIA_DESK_TRANSCRIBE_BILLING: JSON.stringify(uploads.transcribeBilling),
    });
  });
});

describe("the deploy's check names each missing or wrong setting and its part, never a secret", () => {
  it("refuses settings before anything is deployed", async () => {
    expect(await refusal(withDesk({ parts: ["making"], making }))).toContain(
      "mediaDesk.budgetMicrousd: missing: a media budget in µUSD, for the making part; there is no default",
    );
    expect(await refusal(withDesk({ parts: ["pictures"], budgetMicrousd: 1 }, null))).toContain(
      "mediaDesk.budgetMicrousd: set only with uploads or making on",
    );
    expect(await refusal(withDesk({ parts: ["uploads"], budgetMicrousd: 1 }))).toContain(
      "mediaDesk.uploads: missing: the uploads part needs its settings",
    );
    expect(await refusal(withDesk({ parts: ["pictures"], making }, null))).toContain(
      "mediaDesk.making: set only with the making part on",
    );
    expect(
      await refusal(withDesk({ parts: ["making"], budgetMicrousd: 1, making }, null)),
    ).toContain(
      "resources.buckets.mediaDesk: missing: the desk's bucket, for the files of the making part",
    );
    expect(await refusal(withDesk({ parts: ["photos"] }, null))).toMatch(/mediaDesk\.parts\.0/u);
    expect(await refusal(withDesk({ parts: ["pictures", "pictures"] }, null))).toContain(
      "each part is named once",
    );
    expect(
      await refusal(
        withDesk({
          parts: ["uploads"],
          budgetMicrousd: 1,
          uploads: { ...uploads, judgeModel: undefined },
        }),
      ),
    ).toMatch(/mediaDesk\.uploads\.judgeModel/u);
  });

  it("refuses the model names the desk itself would refuse at its start", async () => {
    const made = (change: object) =>
      withDesk({ parts: ["making"], budgetMicrousd: 1, making: { ...making, ...change } });
    expect(mediaDeskDefaultReader).toBe(DEFAULT_READER);
    // The reader left out is the default one, so a painter of that model is its own reader.
    expect(await refusal(made({ painter: route(DEFAULT_READER) }))).toContain(
      `mediaDesk.making: the making part's reader must be a different model from its painter; both are ${DEFAULT_READER}`,
    );
    expect(await refusal(made({ sound: route("  ") }))).toContain(
      "mediaDesk.making.sound.model: names no model",
    );
    for (const field of ["describeModel", "transcribeModel", "judgeModel"])
      expect(
        await refusal(
          withDesk({
            parts: ["uploads"],
            budgetMicrousd: 1,
            uploads: { ...uploads, [field]: " " },
          }),
        ),
      ).toContain(`mediaDesk.uploads.${field}: names no model`);
    // What the check accepts, the desk starts with.
    const all = await withDesk({
      parts: ["pictures", "uploads", "making"],
      budgetMicrousd: 1,
      making,
      uploads: { ...uploads, allowUnmatchedPhotos: true },
    });
    const desk = JSON.parse(deploy(schema.parse(all)).secrets.MEDIA_DESK_CONTAINER_ENV);
    expect(readConfig(desk).making?.reader.model).toBe(DEFAULT_READER);
    expect(readConfig(desk).uploads?.allowUnmatchedPhotos).toBe(true);
  });

  it("takes a radio play's speech and line check together, and the desk starts with them", async () => {
    const made = (change: object) =>
      withDesk({ parts: ["making"], budgetMicrousd: 1, making: { ...making, ...change } });
    const speech = { maxMicrousd: 5_000 };
    const check = { maxMicrousd: MIN_CHECK_MICROUSD };
    expect(mediaDeskMinCheckMicrousd).toBe(MIN_CHECK_MICROUSD);
    for (const alone of [{ speech }, { check }])
      expect(await refusal(made(alone))).toContain(
        "mediaDesk.making: the making part's speech and check come together or not at all",
      );
    expect(
      await refusal(made({ speech, check: { maxMicrousd: MIN_CHECK_MICROUSD - 1 } })),
    ).toContain("mediaDesk.making.check.maxMicrousd");
    const both = schema.parse(await made({ speech, check }));
    const desk = JSON.parse(deploy(both).secrets.MEDIA_DESK_CONTAINER_ENV);
    expect(readConfig(desk).making).toMatchObject({
      speech: { maxCostMicrousd: 5_000 },
      check: { maxCostMicrousd: MIN_CHECK_MICROUSD },
    });
  });

  it("keeps the desk Worker's name from the world's own Worker", async () => {
    const taken = async (mediaDesk: unknown) => {
      const base = await withDesk(mediaDesk, null);
      return { ...base, resources: { ...base.resources, worker: deskWorkerName } };
    };
    expect(await refusal(taken({ parts: ["pictures"] }))).toContain(
      `resources.worker: ${deskWorkerName} is the media desk's own Worker`,
    );
    // Without a desk the name is the world's, but not in the deploy that removes one.
    const off = schema.parse(await taken(undefined));
    await expect(
      removesMediaDesk(off, slug, "development", [{ address: mediaDeskAddresses[0] }], "token"),
    ).rejects.toThrow(`resources.worker: ${deskWorkerName} is the media desk's own Worker`);
  });

  it("names each missing, undeclared, misdeclared or short secret with its parts, and never its value", async () => {
    const config = schema.parse(await withDesk({ parts: ["uploads"], budgetMicrousd: 1, uploads }));
    expect(mediaDeskPreflight(config, declared, env)).toEqual([]);
    const problems = mediaDeskPreflight(
      config,
      {
        ...declared,
        secrets: declared.secrets
          .filter(({ name }) => name !== "MEDIA_DESK_AWS_SECRET_ACCESS_KEY")
          .map((secret) =>
            secret.name === "MEDIA_DESK_AI_GATEWAY_API_KEY"
              ? { ...secret, consumer: "runtime/model-gateway" as const }
              : secret,
          ),
      },
      { ...env, MEDIA_DESK_OWNER_TOKEN: "tiny-token", MEDIA_DESK_ANTHROPIC_API_KEY: " " },
    );
    expect(problems).toEqual([
      "MEDIA_DESK_OWNER_TOKEN: shorter than 16 characters (uploads)",
      "MEDIA_DESK_AI_GATEWAY_API_KEY: declared for runtime/model-gateway in development.secrets.json, not for media-desk (uploads)",
      "MEDIA_DESK_AWS_SECRET_ACCESS_KEY: not declared in development.secrets.json (uploads)",
      "MEDIA_DESK_ANTHROPIC_API_KEY: missing from the deploy's environment (uploads)",
    ]);
    for (const value of [...Object.values(env), "tiny-token"])
      expect(problems.join()).not.toContain(value);
  });

  it("reports plainly a token that cannot reach Cloudflare Containers, naming the permission", async () => {
    const config = schema.parse(await withDesk({ parts: ["pictures"] }, null));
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
      "the media desk needs the permission Account › Containers: Edit",
    );
    await expect(assertContainerAccess(config, "token", token(200))).resolves.toBeUndefined();
    // Turning a desk off needs it too: checked for a desk the state holds, before the first apply.
    const off = schema.parse(await fixture());
    const removes = (held: string, push: number) =>
      removesMediaDesk(off, slug, "development", [{ address: held }], "token", token(push));
    for (const held of mediaDeskAddresses)
      await expect(removes(held, 403)).rejects.toThrow("Account › Containers: Edit");
    expect(await removes(mediaDeskAddresses[0]!, 200)).toBe(true);
    expect(await removes("neon_project.world[0]", 403)).toBe(false);
    const run = await readFile(path.join(root, "scripts/ci/deploy.mjs"), "utf8");
    expect(run.indexOf("await removesMediaDesk(")).toBeLessThan(
      run.indexOf('await apply("provision"'),
    );
  });
});

describe("the deploy makes the desk's keys, address and bucket, and tells the world and desk about each other", () => {
  it("hands each side its own key and the other's public half, and the world the desk's address", async () => {
    const config = schema.parse(await withDesk({ parts: ["pictures"] }, null));
    const published = deploy(config);
    const worldKey = seedJwk(seeds.world);
    const deskKey = seedJwk(seeds.desk);
    expect(Object.keys(worldKey).sort()).toEqual(["crv", "d", "kty", "x"]);
    expect(published.url).toBe(`https://${config.domains.runtime}/media-desk`);
    expect(JSON.parse(published.world.vars.MEDIA_DESK)).toEqual({
      url: published.url,
      publicKey: { kty: "OKP", crv: "Ed25519", x: deskKey.x },
    });
    expect(JSON.parse(published.world.secrets.MEDIA_DESK_SIGNING_JWK)).toEqual(worldKey);
    // The world's Worker is bound to the desk's: its fetch to its own host passes by the route.
    expect(published.world.services).toEqual([
      { binding: "MEDIA_DESK_SERVICE", service: published.name },
    ]);
    const desk = JSON.parse(published.secrets.MEDIA_DESK_CONTAINER_ENV);
    expect(JSON.parse(desk.MEDIA_DESK_PRIVATE_JWK)).toEqual(deskKey);
    expect(JSON.parse(desk.MEDIA_DESK_WORLD_PUBLIC_JWK)).toEqual({
      kty: "OKP",
      crv: "Ed25519",
      x: worldKey.x,
    });
    expect(desk.MEDIA_DESK_WORLD).toBe(world.id);
    expect(() => seedJwk("c2hvcnQ=")).toThrow("not 32 bytes");
  });

  it("makes the key seeds in OpenTofu, which never holds them for a world without a desk", () => {
    expect(resource('resource "random_bytes" "media_desk"')).toContain("length   = 32");
    expect(mainTf).toContain('output "media_desk_seeds"');
  });
});

describe("the desk runs beside the world's database, its bucket as near as R2 allows", () => {
  it("places the container, its Durable Object and its bucket by the database's region", async () => {
    const config = schema.parse(
      await withDesk({ parts: ["pictures", "making"], budgetMicrousd: 1, making }),
    );
    const { wrangler, region } = deploy(config);
    expect(config.resources.database.region).toBe("aws-us-west-2");
    expect(region).toEqual({ hint: "wnam", container: "WNAM" });
    expect(wrangler.containers).toEqual([
      expect.objectContaining({
        name: "clockgrove-clockgrove-test-world--development--media-desk",
        class_name: "MediaDesk",
        image: path.join(root, "apps/media-desk/Dockerfile"),
        image_build_context: root,
        max_instances: 1,
        constraints: { regions: ["WNAM"] },
      }),
    ]);
    // Wrangler pipes the Dockerfile to Docker, which then reads only the context's own ignore file.
    const ignored = (await readFile(path.join(root, ".dockerignore"), "utf8")).split("\n");
    expect(ignored.filter((line) => !line.startsWith("#"))[0]).toBe("*");
    expect(ignored).toContain("**/node_modules");
    expect(wrangler.vars.MEDIA_DESK_LOCATION_HINT).toBe("wnam");
    expect(wrangler.placement).toEqual({ region: "aws:us-west-2" });
    // OpenTofu makes every bucket with the same hint, and never replaces one made elsewhere.
    expect(mainTf).toContain('storage_hint = local.cloud ? { "aws-us-west-2" = "wnam" }');
    const buckets = resource('resource "cloudflare_r2_bucket" "artifacts"');
    expect(buckets).toContain("location = local.storage_hint");
    expect(buckets).toContain("ignore_changes = [location]");
    expect(mediaDeskPlan(config, world, "development")).toMatchObject({
      url: `https://${config.domains.runtime}/media-desk`,
      container: { region: "WNAM" },
      durableObjectLocationHint: "wnam",
      bucket: { name: bucket, locationHint: "wnam" },
      tokenPermission: "Account › Containers: Edit",
    });
  });

  it("answers under the world's host at /media-desk, handing the desk its own path", async () => {
    const forwarded = deskRequest(new Request("https://world.test/media-desk/intake/answer?x=1"));
    expect(forwarded?.url).toBe("https://world.test/intake/answer?x=1");
    expect(deskRequest(new Request("https://world.test/media-desks"))).toBeUndefined();
    // biome-ignore lint/suspicious/noTemplateCurlyInString: OpenTofu's own interpolation
    expect(mainTf).toContain('pattern = "${local.config.domains.runtime}/media-desk/*"');
  });
});

describe("turning the desk off removes the running service, never the kept files", () => {
  const change = (address: string, actions: string[]) => ({ address, change: { actions } });
  const plan = (...changes: ReturnType<typeof change>[]) => ({ resource_changes: changes });

  it("drops its keys and route only in the routing plan, and never its bucket", async () => {
    const off = schema.parse(await withDesk(undefined));
    const on = schema.parse(await withDesk({ parts: ["pictures"] }));
    const removal = plan(...mediaDeskAddresses.map((address) => change(address, ["delete"])));
    expect(() => verifyPlan(removal, off, "routing", true)).not.toThrow();
    expect(() => verifyPlan(removal, off, "provision", true)).toThrow("destructive");
    expect(() => verifyPlan(removal, on, "routing", true)).toThrow("destructive");
    const bucketGone = plan(change('cloudflare_r2_bucket.artifacts["mediaDesk"]', ["delete"]));
    expect(() => verifyPlan(bucketGone, off, "routing", true)).toThrow("destructive");
    // The bucket stays declared when the desk is off, so its files are kept.
    expect(resourceAddresses(off)).toContain('cloudflare_r2_bucket.artifacts["mediaDesk"]');
    expect(mediaDeskVars([{ address: mediaDeskAddresses[2] }])).toEqual([
      "-var=media_desk_keys=false",
      "-var=preserve_media_desk_route=true",
    ]);
  });

  it("deletes the world's key, the desk Worker's own container and the Worker, and nothing else", async () => {
    const config = schema.parse(await withDesk(undefined));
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
    expect(await removeMediaDesk(config, slug, "development", "token", request)).toEqual({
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

  it("answers plainly when the desk is down, which the world reads as off", async () => {
    vi.useFakeTimers();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const answer = deskObject(fakeContainer({ up: false })).fetch(
        new Request("https://desk/intake"),
      );
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      await vi.runAllTimersAsync();
      expect((await answer).status).toBe(503);
      expect(await (await answer).json()).toEqual({ error: "media-desk-down" });
    } finally {
      vi.useRealTimers();
      quiet.mockRestore();
    }
  });
});

/**
 * A container as workerd gives it to a Durable Object, which only Cloudflare or Docker can run: its
 * port refuses `https:` URLs, and `running` follows a container's end only while it is monitored.
 */
function fakeContainer({ up = true, refusals = 0 } = {}) {
  const ends: (() => void)[] = [];
  const events: string[] = [];
  return {
    events,
    running: false,
    start({ env: given }: { env: { NAME?: string } }) {
      this.running = true;
      events.push(`start ${given.NAME}`);
    },
    monitor() {
      return new Promise<void>((resolve) =>
        ends.push(() => {
          this.running = false;
          resolve();
        }),
      );
    },
    signal(number: number) {
      events.push(`signal ${number}`);
      for (const end of ends.splice(0)) end();
    },
    async destroy() {
      this.running = false;
    },
    getTcpPort: () => ({
      async fetch(url: string) {
        if (url.startsWith("https:")) throw new Error("HTTPS is not currently supported");
        if (!up || refusals-- > 0) throw new Error("connection refused");
        return new Response(url);
      },
    }),
  };
}
const deskObject = (
  container: ReturnType<typeof fakeContainer>,
  name = "first",
  kept = new Map<string, unknown>(),
) =>
  new MediaDesk(
    {
      container,
      storage: {
        get: async (key: string) => kept.get(key),
        put: async (key: string, value: unknown) => void kept.set(key, value),
      },
    },
    { MEDIA_DESK_PORT: "8080", MEDIA_DESK_CONTAINER_ENV: JSON.stringify({ NAME: name }) },
  );

describe("the desk Worker runs one desk, with the settings deployed last", () => {
  const ask = async (desk: MediaDesk) =>
    (await desk.fetch(new Request("https://world.test/intake"))).text();

  it("starts a stopped desk once for requests that arrive together, and each waits for it", async () => {
    const container = fakeContainer({ refusals: 1 });
    const desk = deskObject(container);
    expect(await Promise.all([ask(desk), ask(desk)])).toEqual([
      "http://world.test/intake",
      "http://world.test/intake",
    ]);
    expect(container.events).toEqual(["start first"]);
    // One that stops by itself is started again.
    container.signal(9);
    expect(await ask(desk)).toBe("http://world.test/intake");
    expect(container.events).toEqual(["start first", "signal 9", "start first"]);
  });

  it("restarts a running desk when a deploy changed its settings, and only then", async () => {
    const container = fakeContainer();
    const kept = new Map<string, unknown>();
    await ask(deskObject(container, "first", kept));
    await ask(deskObject(container, "first", kept));
    expect(container.events).toEqual(["start first"]);
    await ask(deskObject(container, "second", kept));
    expect(container.events).toEqual(["start first", "signal 15", "start second"]);
    // Its environment holds secrets: only a digest is stored.
    expect([...kept.values()]).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/u)]);
  });
});

describe("a world without a desk deploys exactly what it does now", () => {
  it("adds no desk resource, OpenTofu variable or plan for it", async () => {
    const config = schema.parse(await fixture());
    expect(config.mediaDesk).toBeUndefined();
    expect(mediaDeskPlan(config, world, "development")).toBeUndefined();
    expect(mediaDeskPreflight(config, declared, {})).toEqual([]);
    // Its variables and secrets: tests/infra/media-desk-off.journey.test.ts.
    // A state that never held a desk keeps both of its OpenTofu variables at their defaults.
    expect(mediaDeskVars([{ address: "neon_project.world[0]" }])).toEqual([
      "-var=media_desk_keys=false",
      "-var=preserve_media_desk_route=false",
    ]);
    // Every desk resource is counted out without `mediaDesk`, and no other bucket moves.
    expect(mainTf).toContain(
      "media_desk        = local.cloud && try(local.config.mediaDesk, null) != null",
    );
    expect(resource('resource "random_bytes" "media_desk"')).toContain(
      "local.media_desk || (local.media_desk_kept && var.media_desk_keys)",
    );
  });
});

it("expires the desk's held files after a day, in its bucket only", () => {
  const retention = resource('resource "cloudflare_r2_bucket_lifecycle" "retention"');
  expect(retention).toMatch(
    /each\.key == "mediaDesk" \? \[\{[^\]]*prefix = "hold\/"[^\]]*max_age = 86400[^\]]*\}\] : \[\]/u,
  );
  expect(retention).toContain('prefix = "ephemeral/"');
});

it("names the offered transcription model even without media search", async () => {
  const settings = { parts: ["uploads"], budgetMicrousd: 1, uploads };
  expect(schema.parse(await withDesk(settings)).mediaDesk?.uploads?.transcribeModel).toBe(
    "deepgram/nova-3",
  );
  expect(
    await refusal(withDesk({ ...settings, uploads: { ...uploads, transcribeModel: "unlisted" } })),
  ).toContain("deepgram/nova-3");
});

it("sends timed speech to the index from a recorded gateway response", async () => {
  const { gatewayTranscriber } = await import(
    "../../apps/media-factory/src/adapters/transcription.ts"
  );
  const { mediaSearchIndex } = await import("../../apps/runtime/src/media-search-index.ts");
  const { deepgram } = JSON.parse(
    await readFile(path.join(root, "apps/media-desk/test/fixtures/recorded-http.json"), "utf8"),
  );
  const speech = gatewayTranscriber({
    apiKey: "recorded",
    model: uploads.transcribeModel,
    billing: { kind: "duration", microusdPerMinute: 6000 },
    fetch: async () => Response.json(deepgram),
  });
  const { text, times } = await speech.transcribe(new Uint8Array(8), {
    signal: new AbortController().signal,
  });
  const index = mediaSearchIndex({
    MEDIA_SEARCH: JSON.stringify({
      url: "https://index.invalid",
      tenantId: "tenant",
      worldId: "world",
    }),
    MEDIA_SEARCH_KEY: "recorded",
  });
  // Replay the due row and record the real GroveIndex HTTP request.
  const puts: unknown[] = [];
  const http = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url) === "https://index.invalid/v1/collections/default/put")
      puts.push(JSON.parse(String(init?.body)));
    return Response.json(
      { ids: [], queued: [], writtenIds: ["memo"] },
      { headers: { "groveindex-version": "1.0.0" } },
    );
  });
  try {
    await index?.reconcile((operation) =>
      operation({
        async query(sql) {
          return {
            rows: sql.includes("media_search_due")
              ? [{ thing: "memo", kind: "sound", rooms: [], words: text, times }]
              : [],
          };
        },
      }),
    );
  } finally {
    http.mockRestore();
  }
  expect(puts).toMatchObject([
    {
      documents: [
        {
          id: "memo",
          document: {
            markdown: "Meet me",
            anchors: [
              { id: "cue0", startS: 0.125, endS: 4 },
              { id: "cue1", startS: 7.5, endS: 11.75 },
            ],
            segments: [
              { start: 0, end: 4, anchors: ["cue0"] },
              { start: 4, end: 7, anchors: ["cue1"] },
            ],
          },
        },
      ],
    },
  ]);
});
