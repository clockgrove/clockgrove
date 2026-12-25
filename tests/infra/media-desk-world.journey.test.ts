// A world in its own repository, laid out as `create-clockgrove` makes it (a pack, its
// `CLOCKGROVE_COMMIT` pin and `deploy/` inputs), turns its media desk on in its environment, as
// clockgrove/cave-crawl#81 does: drawn pictures and making, no uploads. Offline, as far as a deploy
// goes without an account: the deploy's own check, its dry run of what it would create, and the desk
// started with the command its image runs and the environment the deploy hands its container. The
// world's signer, from what the deploy hands the world, gets a picture drawn through the client SDK.
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import deskWorker, { MediaDesk } from "../../apps/media-desk/cloudflare/desk-worker.mjs";
import { readySet } from "../../apps/media-desk/src/radio/set.ts";
import {
  mediaDeskConfig,
  mediaDeskFetch,
  mediaDeskSigner,
} from "../../apps/runtime/src/media-desk.ts";
import {
  MediaDeskPictures,
  MediaDeskRadio,
  MediaDeskSounds,
} from "../../packages/client/src/index.ts";
import { root } from "../../scripts/ci/evidence.mjs";
import {
  mediaDeskDeployment,
  mediaDeskPlan,
  mediaDeskPreflight,
  mediaDeskWorldFiles,
  withMediaDeskFiles,
} from "../../scripts/ci/media-desk-deploy.mjs";
import { readWorld, readWorldEnvironment } from "../../scripts/world/repository.mjs";
import * as scratch from "../cloud/scratch-worlds.mjs";

afterAll(scratch.removeScratchWorlds);

const environment = "production";
const name = scratch.names(scratch.harbour);
const making = {
  painter: { model: "openai/gpt-image-2.6-sunburst", maxMicrousd: 50_000 },
  sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxMicrousd: 50_000 },
  reader: { maxMicrousd: 5_000 },
  speech: { maxMicrousd: 5_000 },
  check: { maxMicrousd: 1_000 },
};
const radio = {
  narrator: "fable",
  inhabitant: "echo",
  visitor: "nova",
  places: { "Cave mouth": { ambience: "drip" } },
};
const JPEG = Buffer.from(
  "\xff\xd8\xff\xe0\0\x10JFIF\0\x01\x01\0\0\x01\0\x01\0\0\xff\xd9",
  "latin1",
);
const deskSecrets = [
  "MEDIA_DESK_OWNER_TOKEN",
  "MEDIA_DESK_STORE_ACCESS_KEY_ID",
  "MEDIA_DESK_STORE_SECRET_ACCESS_KEY",
  "MEDIA_DESK_AI_GATEWAY_API_KEY",
];
const env = Object.fromEntries(
  deskSecrets.map((secret) => [secret, `stand-in-${secret.toLowerCase()}`]),
);

/**
 * The desk's Worker as the world's binding gives it, its container's port being the desk started
 * here: only Cloudflare or Docker runs a container for a Durable Object. As in workerd, the port
 * takes plain HTTP only.
 */
function boundDesk(deployment: ReturnType<typeof mediaDeskDeployment>, port: number) {
  const container = {
    running: false,
    start() {
      this.running = true;
    },
    monitor: () => new Promise<void>(() => {}),
    getTcpPort: () => ({
      fetch(url: string, request?: Request) {
        const { protocol, pathname } = new URL(url);
        expect(protocol).toBe("http:");
        return fetch(new Request(`http://127.0.0.1:${port}${pathname}`, request));
      },
    }),
  };
  const storage = { get: async () => undefined, put: async () => undefined };
  const vars = { ...deployment.wrangler.vars, ...deployment.secrets };
  const object = new MediaDesk({ container, storage }, vars);
  const env = { ...vars, MEDIA_DESK: { idFromName: String, get: () => object } };
  return {
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      deskWorker.fetch(new Request(input, init), env),
  };
}

/** The lighthouse as the scratch world's pack, its lamp's photograph a file the pack carries. */
async function packWithPhoto(directory: string) {
  const lighthouse = path.join(root, "examples/world-packs/shared-lighthouse");
  const resources = path.join(directory, "resources");
  await rm(resources, { recursive: true });
  await cp(path.join(lighthouse, "resources"), resources, { recursive: true });
  const visitors = "policies/visitors.json";
  const policy = JSON.parse(await readFile(path.join(resources, visitors), "utf8"));
  const asset = { assetId: "asset.moons", file: "prints/moons.jpg" };
  policy.entities.find((entity: { id: string }) => entity.id === "beacon.lamp").media = {
    kind: "photograph",
    description: "Two moons.",
    ...asset,
  };
  const bytes = JSON.stringify(policy);
  await writeFile(path.join(resources, visitors), bytes);
  const manifest = JSON.parse(await readFile(path.join(lighthouse, "manifest.json"), "utf8"));
  manifest.id = scratch.harbour.id;
  manifest.policies.find((entry: { path: string }) => entry.path === visitors).sha256 = createHash(
    "sha256",
  )
    .update(bytes)
    .digest("hex");
  await writeFile(path.join(directory, "manifest.json"), JSON.stringify(manifest));
  await mkdir(path.join(directory, "media/prints"), { recursive: true });
  await writeFile(path.join(directory, "media", asset.file), JPEG);
  await writeFile(path.join(directory, "media/unnamed.jpg"), JPEG);
}

/** The scratch world's repository with the desk turned on in its environment. */
async function worldWithDesk() {
  const directory = await scratch.scratchWorld(scratch.head);
  await packWithPhoto(directory);
  const file = (kind: string) =>
    path.join(directory, `deploy/environments/${environment}${kind}.json`);
  const config = JSON.parse(await readFile(file(""), "utf8"));
  config.mediaDesk = { parts: ["pictures", "making"], budgetMicrousd: 2_000_000, making };
  config.resources.buckets.mediaDesk = name("media");
  await writeFile(file(""), JSON.stringify(config));
  const secrets = JSON.parse(await readFile(file(".secrets"), "utf8"));
  secrets.secrets.push(...deskSecrets.map((secret) => ({ name: secret, consumer: "media-desk" })));
  await writeFile(file(".secrets"), JSON.stringify(secrets));
  // Its look file, with the voices of its radio play, and its own sound set.
  const picture = path.join(directory, "picture");
  await cp(path.join(root, "apps/media-desk/test/fixtures/pictures/ink/picture"), picture, {
    recursive: true,
  });
  const look = JSON.parse(await readFile(path.join(picture, "look.json"), "utf8"));
  await writeFile(path.join(picture, "look.json"), JSON.stringify({ ...look, radio }));
  await mkdir(path.join(directory, "sounds"));
  await writeFile(path.join(directory, "sounds/drip.wav"), readySet().get("water")!.bytes);
  await writeFile(path.join(directory, "sounds/set.json"), JSON.stringify({ drip: "drip.wav" }));
  return directory;
}

const freePort = async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  server.close();
  return port;
};

/**
 * R2's S3 endpoint, in memory: objects put, read, listed and deleted, and no versioning, as R2
 * answers. The only stand-in here, since no account is reached offline.
 */
async function bucketStandIn() {
  const objects = new Map<string, Buffer>();
  const server = createHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://r2");
    const key = decodeURIComponent(url.pathname).split("/").slice(2).join("/");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const xml = (status: number, body: string) => {
      response.writeHead(status, { "content-type": "application/xml" });
      response.end(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
    };
    const missing = () => xml(404, "<Error><Code>NoSuchKey</Code><Message>none</Message></Error>");
    if (url.searchParams.has("versioning"))
      return xml(501, "<Error><Code>NotImplemented</Code><Message>not on R2</Message></Error>");
    if (key === "") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const keys = [...objects.keys()].filter((name) => name.startsWith(prefix)).sort();
      return xml(
        200,
        `<ListBucketResult><KeyCount>${keys.length}</KeyCount>${keys
          .map(
            (name) =>
              `<Contents><Key>${name}</Key><Size>${objects.get(name)!.length}</Size></Contents>`,
          )
          .join("")}<IsTruncated>false</IsTruncated></ListBucketResult>`,
      );
    }
    if (request.method === "PUT") {
      if (request.headers["if-none-match"] === "*" && objects.has(key))
        return xml(412, "<Error><Code>PreconditionFailed</Code><Message>held</Message></Error>");
      objects.set(key, Buffer.concat(chunks));
      response.writeHead(200, { etag: '"0"' });
      return response.end();
    }
    if (request.method === "DELETE") {
      objects.delete(key);
      response.writeHead(204);
      return response.end();
    }
    const body = objects.get(key);
    if (body === undefined) return missing();
    response.writeHead(200, { "content-length": body.length, etag: '"0"' });
    response.end(request.method === "HEAD" ? undefined : body);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  return { endpoint: `http://127.0.0.1:${port}`, close: () => server.close() };
}

/** The desk's image command (apps/media-desk/Dockerfile), run from its working directory. */
async function startDesk(deskEnv: Record<string, string>, port: number): Promise<ChildProcess> {
  const dockerfile = await readFile(path.join(root, "apps/media-desk/Dockerfile"), "utf8");
  const [command, ...args] = JSON.parse(/^CMD (.+)$/mu.exec(dockerfile)![1]!) as string[];
  const workdir = [...dockerfile.matchAll(/^WORKDIR (.+)$/gmu)].at(-1)![1]!;
  expect([command, workdir]).toEqual(["node", "/clockgrove/apps/media-desk"]);
  return spawn(process.execPath, args, {
    cwd: path.join(root, "apps/media-desk"),
    // Only what a container's own process has besides the deploy's environment.
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      ...deskEnv,
      MEDIA_DESK_PORT: String(port),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
}

it("deploys the desk with the world's own deploy, offline as far as it goes, and draws a picture", async () => {
  const world = await readWorld(await worldWithDesk());
  const { config, secrets } = await readWorldEnvironment(world, environment);

  // The deploy's own check: each secret the parts need, by name and part, before anything runs.
  expect(mediaDeskPreflight(config, secrets, {})).toEqual([
    "MEDIA_DESK_OWNER_TOKEN: missing from the deploy's environment (pictures, making)",
    "MEDIA_DESK_STORE_ACCESS_KEY_ID: missing from the deploy's environment (making)",
    "MEDIA_DESK_STORE_SECRET_ACCESS_KEY: missing from the deploy's environment (making)",
    "MEDIA_DESK_AI_GATEWAY_API_KEY: missing from the deploy's environment (making)",
  ]);
  expect(mediaDeskPreflight(config, secrets, env)).toEqual([]);

  // The world's look file and sound set, read as the desk will read them.
  const files = await mediaDeskWorldFiles(config, world.directory);
  expect(files).toEqual({
    picture: path.join(world.directory, "picture"),
    sounds: path.join(world.directory, "sounds"),
    media: [
      {
        assetId: "asset.moons",
        path: "prints/moons.jpg",
        mediaType: "image/jpeg",
        bytes: expect.anything(),
      },
    ],
  });

  // Its dry run: what the one deploy would create, and where.
  expect(mediaDeskPlan(config, world, environment, files)).toEqual({
    parts: ["pictures", "making"],
    url: `https://${scratch.harbour.host}/media-desk`,
    worker: name("media-desk"),
    container: { name: name("media-desk"), region: "WNAM", instanceType: "standard-1" },
    durableObjectLocationHint: "wnam",
    bucket: { name: name("media"), locationHint: "wnam" },
    look: "picture/look.json",
    soundSet: "sounds/set.json",
    media: ["media/prints/moons.jpg"],
    keys: "the world's and the desk's Ed25519 keys, made by OpenTofu",
    world: ["MEDIA_DESK", "MEDIA_DESK_SIGNING_JWK"],
    secrets: deskSecrets,
    tokenPermission: "Account › Containers: Edit",
  });

  // What it publishes, from seeds as OpenTofu makes them.
  const seeds = {
    world: randomBytes(32).toString("base64"),
    desk: randomBytes(32).toString("base64"),
  };
  const deployment = mediaDeskDeployment({ config, world, environment, seeds, env, root, files });
  const deskEnv = JSON.parse(deployment.secrets.MEDIA_DESK_CONTAINER_ENV);

  // The image's build finds the world's files where the desk's settings say, and nothing of an
  // earlier world; none is left in the checkout after it. A copy stands in for the image.
  const checkout = await mkdtemp(path.join(tmpdir(), "desk-image-"));
  const image = await mkdtemp(path.join(tmpdir(), "desk-image-"));
  await mkdir(path.join(checkout, "apps/media-desk/world/other"), { recursive: true });
  await withMediaDeskFiles(checkout, files, () => cp(checkout, image, { recursive: true }));
  expect(await readdir(path.join(checkout, "apps/media-desk"))).toEqual([]);
  expect((await readdir(path.join(image, "apps/media-desk/world"))).sort()).toEqual([
    "media",
    "picture",
    "sounds",
  ]);
  // Of the pack's own media, only the file a thing names, and the index it opens by.
  expect(await readdir(path.join(image, "apps/media-desk/world/media"))).toHaveLength(2);
  for (const setting of [
    "MEDIA_DESK_LOOK_DIR",
    "MEDIA_DESK_SOUND_SET",
    "MEDIA_DESK_AUTHORED_DIR",
  ]) {
    expect(deskEnv[setting]).toMatch(/^\/clockgrove\/apps\/media-desk\/world\//u);
    deskEnv[setting] = deskEnv[setting].replace("/clockgrove", image);
  }

  // The desk, started as its image starts it, with that environment; its bucket's endpoint is the
  // stand-in's.
  const bucket = await bucketStandIn();
  const r2 = `https://${config.safeIds.cloudflareAccountId}.r2.cloudflarestorage.com`;
  expect(deskEnv.MEDIA_DESK_KEEP_URI).toContain(`endpoint=${r2}&`);
  deskEnv.MEDIA_DESK_KEEP_URI = deskEnv.MEDIA_DESK_KEEP_URI.replace(r2, bucket.endpoint);
  const port = await freePort();
  const desk = await startDesk(deskEnv, port);
  let stderr = "";
  desk.stderr?.on("data", (chunk) => (stderr += chunk));
  try {
    const url = `http://127.0.0.1:${port}`;
    for (let attempt = 0; ; attempt++) {
      const answer = await fetch(`${url}/`).catch(() => undefined);
      if (answer) break;
      expect(desk.exitCode, stderr).toBeNull();
      expect(attempt, stderr).toBeLessThan(300);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // The world, from what the deploy hands it, at the desk's published address through its binding.
    const worldConfig = mediaDeskConfig(
      deployment.world.vars.MEDIA_DESK,
      deployment.world.secrets.MEDIA_DESK_SIGNING_JWK,
    );
    if (worldConfig === undefined || worldConfig === "invalid") throw new Error("world refused");
    expect(worldConfig.url).toBe(`https://${scratch.harbour.host}/media-desk`);
    const deskFetch = mediaDeskFetch(boundDesk(deployment, port));
    const signer = mediaDeskSigner(worldConfig, `https://${scratch.harbour.host}`);
    const scope = {
      tenantId: "tenant",
      worldId: "world",
      timelineId: "timeline",
      spaceId: "space",
    };
    const answers = JSON.parse(
      await readFile(
        path.join(root, "apps/media-desk/test/fixtures/pictures/answers.json"),
        "utf8",
      ),
    );
    // A player's client, given the published address, asks under its path.
    const allowed = { allowed: true } as const;
    const refused = { allowed: false, reason: "world_disallows" } as const;
    const settings = {
      media: {
        picture: allowed,
        ambient_sound: allowed,
        voice: refused,
        comic_strip: refused,
        gazette: refused,
        video: refused,
      },
      mediaPass: await signer.pass(scope, "player", ["picture", "ambient_sound"]),
    };
    const asked: string[] = [];
    const options = {
      deskUrl: worldConfig.url,
      waitMs: 30_000,
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        asked.push(String(input));
        return deskFetch(String(input), init);
      },
    };
    const pictures = new MediaDeskPictures(options);
    pictures.useSettings(settings);
    const picture = await pictures.picture(answers.ada[1]);
    expect(picture?.svg, stderr).toMatch(/^<svg/u);
    const sounds = new MediaDeskSounds(options);
    sounds.useSettings(settings);
    await sounds.clip(answers.ada[1]);
    // The place's own sound, by the world's look file and from its own set: no model is called.
    const play = new MediaDeskRadio(options);
    play.useSettings(settings);
    play.sound(true);
    const place = await play.place({
      ...answers.ada[1],
      look: { ...answers.ada[1].look, name: "Cave mouth" },
    });
    expect(place, stderr).toMatchObject({
      type: "audio/mpeg",
      transcript: [{ name: "Cave mouth: drip." }],
    });
    expect(asked).toEqual(
      ["pictures", "sounds", "ambience"].map((route) => `${worldConfig.url}/${route}`),
    );

    // The author's photograph, with uploads off, to the world's signed request and no other: not
    // the same one again, one signed for something else, a guessed name, or none.
    const asset = async (token = "") => {
      const headers = { authorization: `Bearer ${token}` };
      const response = await deskFetch(`${worldConfig.url}/asset`, { method: "POST", headers });
      const bytes = Buffer.from(await response.arrayBuffer());
      return response.ok ? [response.headers.get("content-type"), bytes] : response.status;
    };
    const signed = await signer.request(scope, "asset", "player", "asset.moons");
    expect(await asset(signed), stderr).toEqual(["image/jpeg", JPEG]);
    const brought = await signer.request(scope, "file", "player", "asset.moons");
    for (const token of [signed, brought, undefined]) expect(await asset(token)).toBe(401);
    for (const guess of ["beacon.lamp", "prints/moons.jpg", "0", "index.json"])
      expect(await asset(await signer.request(scope, "asset", "player", guess))).toBe(404);

    // Uploads are off on this desk, and say so.
    const upload = await deskFetch(`${worldConfig.url}/upload/intake`, { method: "POST" });
    expect(upload.status).toBe(503);
    expect(await upload.json()).toEqual({ error: "media-part-off", part: "uploads" });
  } finally {
    bucket.close();
    desk.kill();
    if (desk.exitCode === null) await once(desk, "exit");
  }
}, 120_000);

it("stops before anything is applied at a look file, sound set or media file it would refuse, or a radio play with no voices", async () => {
  const world = await readWorld(await worldWithDesk());
  const { config } = await readWorldEnvironment(world, environment);
  const check = () => mediaDeskWorldFiles(config, world.directory);
  const look = path.join(world.directory, "picture/look.json");
  const whole = JSON.parse(await readFile(look, "utf8"));
  await writeFile(
    look,
    JSON.stringify({ ...whole, radio: { ...radio, narrator: "Morgan Freeman" } }),
  );
  await expect(check()).rejects.toThrow(
    "media desk not ready: picture/look.json: look.json radio.narrator: must be one of the voice styles",
  );
  await writeFile(look, JSON.stringify({ ...whole, radio: undefined }));
  await expect(check()).rejects.toThrow("mediaDesk.making.speech: a radio play needs its voices");
  await writeFile(look, JSON.stringify(whole));
  await writeFile(path.join(world.directory, "sounds/set.json"), '{ "drip": "gone.wav" }');
  await expect(check()).rejects.toThrow("media desk not ready: sounds/set.json: ");
  await rm(path.join(world.directory, "sounds"), { recursive: true });
  await symlink("/etc/hostname", path.join(world.directory, "picture/extra.png"));
  await expect(check()).rejects.toThrow("picture/extra.png is a symbolic link");
  await rm(path.join(world.directory, "picture/extra.png"));
  await rm(path.join(world.directory, "media/prints/moons.jpg"));
  await expect(check()).rejects.toThrow('"beacon.lamp" names media/prints/moons.jpg');
});
