import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { expect, it, onTestFailed } from "vitest";
import { encodePng, sha256Hex } from "../../packages/assets/src/index.ts";
import { readPackDirectory, sdkSource } from "../../packages/simulator/cli/pack-source.ts";
import { previewSeedProjection } from "../../packages/simulator/src/index.ts";
import { journeyThenShutdown, namedSteps } from "./journey-steps.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
// The golden suite's SwiftShader flags (owner findings on #74): WebGPU and forced WebGL2 both draw.
const GPU_FLAGS = [
  "--enable-unsafe-webgpu",
  "--enable-unsafe-swiftshader",
  "--use-webgpu-adapter=swiftshader",
  "--use-angle=swiftshader",
  "--enable-features=Vulkan",
  "--use-vulkan=swiftshader",
];

// Issue 137: a painterly world whose reviewed output has four pages. A 14-frame walk of 300x700 px
// frames wraps into two rows of six on the `walker` page and continues its last two frames on
// `walker-page-2`, and two 600x1100 px strips overflow the `sheet` atlas onto a second page.
// The fixture's actors stand close together, so each strip paints its own colour in a 40 px square
// at its own offset from the bottom-centre anchor, 4 px further right in each frame; frame edges
// stay transparent.
const STRIPS = [
  ["walker", "walk", "walker", 300, 700, 14, [255, 0, 255], 10],
  ["tall-a", "idle", "sheet", 600, 1100, 1, [0, 255, 255], 280],
  ["tall-b", "idle", "sheet", 600, 1100, 1, [0, 0, 255], 550],
];
async function buildPagedWorld(world) {
  const read = async (file) => JSON.parse(await readFile(path.join(root, file), "utf8"));
  const template = await read("packages/contracts/test/fixtures/asset-manifest/approved.json");
  const profile = await read("worlds/fixture/reference/asset-style.json");
  Object.assign(profile, {
    alpha: { mode: "soft", boundsThreshold: 128 },
    colour: { mode: "unrestricted" },
    edge: "unrestricted",
  });
  for (const limit of Object.values(profile.sizes))
    Object.assign(limit, { maxWidth: 1024, maxHeight: 2048 });
  await mkdir(path.join(world, "reference"), { recursive: true });
  await writeFile(path.join(world, "reference/asset-style.json"), JSON.stringify(profile));
  for (const [assetId, family, atlasId, width, height, count, colour, left] of STRIPS) {
    const [side, top] = [40, height - 41];
    const rgba = new Uint8Array(width * count * height * 4);
    for (let f = 0; f < count; f++)
      for (let y = top; y < top + side; y++)
        for (let x = left + 4 * f; x < left + 4 * f + side; x++)
          rgba.set([...colour, 255], (y * width * count + f * width + x) * 4);
    const png = encodePng({ width: width * count, height, rgba });
    const source = `assets/source/${assetId}/${family}.png`;
    await mkdir(path.join(world, `assets/manifests/${assetId}`), { recursive: true });
    await mkdir(path.dirname(path.join(world, source)), { recursive: true });
    await writeFile(path.join(world, source), png);
    await writeFile(
      path.join(world, `assets/manifests/${assetId}/${family}.json`),
      JSON.stringify({
        ...template,
        assetId,
        animationFamily: family,
        source: { ...template.source, path: source },
        frames: { width, height, count, durationMs: count > 1 ? 100 : null },
        anchor: { x: width / 2, y: height - 1 },
        bounds: { x: left, y: top, width: side + 4 * (count - 1), height: side },
        contentHash: sha256Hex(png),
        atlas: { atlasId, x: 0, y: 0 },
      }),
    );
  }
  const cli = path.join(root, "packages/assets/bin/clockgrove-assets.mjs");
  execFileSync(process.execPath, [cli, "build", "--world", world], { timeout: 30_000 });
  return path.join(world, "assets/reviewed");
}

const steps = () => namedSteps(onTestFailed);
// #401: each Ctrl-C journey starts its own dev:world session (PostgreSQL, migrations, Vite) and a
// browser. On the ubuntu-26.04 runner the journey reaches 240 s: it passed under that limit on most
// runs and timed out at it on main push run 44160374795. 720 s is three times that runner figure.
// The runner's per-test log needs admin rights to read, so no finer runner figure was available.
// For scale, a developer host pinned to 4 and to 2 CPUs took 22-36 s when quiet and 119 s for the
// external pack while the full turbo test run loaded it.

// issue 1002: `pnpm dev:world` serves fixture-hall@1 at the URL it prints, the printed credential signs
// in there, and Ctrl-C removes the temporary database it created.
it("serves the living hall it prints and removes it on Ctrl-C", async () => {
  const at = steps();
  at.step = "dev:world prints its URL and credential";
  const hall = spawn(process.execPath, ["scripts/dev-world.mjs"], {
    cwd: root,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const exited = new Promise((resolve) => hall.on("exit", (code) => resolve(code)));
  const printed = new Promise((resolve) => {
    const read = (chunk) => {
      output += chunk;
      const url = /Open: +(\S+)/u.exec(output)?.[1];
      const credential = /credential "([^"]+)"/u.exec(output)?.[1];
      if (url && credential) resolve({ url: new URL(url), credential });
    };
    hall.stdout.setEncoding("utf8").on("data", read);
    hall.stderr.setEncoding("utf8").on("data", read);
  });
  let browser;
  await journeyThenShutdown(
    at,
    async () => {
      const { url, credential } = await Promise.race([
        printed,
        exited.then((code) => Promise.reject(new Error(`dev:world exited ${code}\n${output}`))),
      ]);
      at.step = "world directory";
      const directory = await fetch(new URL("/v1/runtime/world-directory", url), {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ version: 1 }),
      }).then((response) => response.json());
      const [{ tenantId, worldId, timelineId, spaceId }] = directory.entries;
      expect([directory.entries.length, url.pathname, credential]).toEqual([
        1,
        `/worlds/${tenantId}/${worldId}/${timelineId}/${spaceId}`,
        "hall-observer",
      ]);
      at.step = "browser signs in and the scene arrives";
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      // Issue 474: count audio contexts and record each looping source the shell starts.
      await page.addInitScript(() => {
        const audio = { contexts: 0, loops: [] };
        globalThis.__audio = audio;
        const Native = globalThis.AudioContext;
        globalThis.AudioContext = class extends Native {
          constructor(...options) {
            super(...options);
            audio.contexts += 1;
          }
        };
        const start = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...options) {
          if (this.loop)
            audio.loops.push([this.loopStart, this.loopEnd, this.buffer.duration > 2.5]);
          return start.apply(this, options);
        };
      });
      await page.goto(url.toString());
      // Issue 327: ordinary play asks no owner read; only `?debugger` asks for the world debugger,
      // and the observer lacks runtime:world-inspect, so it is refused and nothing renders.
      const ownerReads = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/v1/runtime/runtime-state")) ownerReads.push(request.url());
      });
      await page.getByLabel("Local session credential").fill(credential);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.getByText(/^Arrival: (text )?scene ready at revision /u).waitFor();
      expect(await page.getByText(/^Arrival: /u).textContent()).toBe(
        "Arrival: scene ready at revision 0.",
      );
      expect(ownerReads).toEqual([]);
      at.step = "audio waits for a gesture, loops the soundtrack and remembers mute";
      const mute = page.getByRole("button", { name: "Mute sound", exact: true });
      await mute.waitFor();
      expect(await page.evaluate(() => globalThis.__audio)).toEqual({ contexts: 0, loops: [] });
      await page.locator("#rw-arrival-status").click();
      // The fixture soundtrack (Ogg Opus, Chromium's pick) loops between frames 24000 and 120000 of 48 kHz.
      await expect
        .poll(() => page.evaluate(() => globalThis.__audio), { timeout: 60_000 })
        .toEqual({ contexts: 1, loops: [[0.5, 2.5, true]] });
      await mute.click();
      expect([
        await mute.getAttribute("aria-pressed"),
        await page.evaluate(() => localStorage.getItem("clockgrove.audio.muted")),
      ]).toEqual(["true", "1"]);
      const asked = new URL(url);
      asked.searchParams.set("debugger", "");
      await page.goto(asked.toString());
      const gate = page.waitForResponse((response) =>
        response.url().endsWith("/v1/runtime/runtime-state"),
      );
      await page.getByLabel("Local session credential").fill(credential);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.getByText(/^Arrival: (text )?scene ready at revision /u).waitFor();
      // The viewer's mute choice survives the reload.
      expect(await mute.getAttribute("aria-pressed", { timeout: 60_000 })).toBe("true");
      expect([
        (await gate).status(),
        await page.locator("summary", { hasText: /^World debugger$/u }).count(),
        await page.getByText(/^World debugger unavailable/u).count(),
      ]).toEqual([403, 0, 0]);
    },
    "Ctrl-C stops dev:world",
    async () => {
      await browser?.close();
      process.kill(-hall.pid, "SIGINT");
    },
  );
  const database = /creating directory (\S+)\/data/u.exec(output)?.[1];
  expect([await exited, typeof database, database && existsSync(database)]).toEqual([
    0,
    "string",
    false,
  ]);
}, 720_000);

it("serves an external pack with its shell and every reviewed atlas page, and cleans up on Ctrl-C", async () => {
  const at = steps();
  const external = await mkdtemp(path.join(tmpdir(), "clockgrove-external-world-"));
  const launcher = path.join(root, "scripts/dev-world.mjs");
  let session;
  let exited;
  let browser;
  let output = "";
  await journeyThenShutdown(
    at,
    async () => {
      await cp(path.join(root, "worlds/fixture"), path.join(external, "external pack"), {
        recursive: true,
      });
      await writeFile(
        path.join(external, "external pack/runtime.json"),
        `{
      "presentationVersion": 1,
      "presentations": [{
        "presentation": {"presentationVersion": 1, "assetManifestVersion": 2,
          "pack": {"id": "clockgrove.test-world", "version": "1.2.0"},
          "bindings": [{"objectId": "beacon.master", "assetId": "walker",
            "animationFamily": "walk", "accessibilityLabel": "External keeper"},
            {"objectId": "beacon.lamp", "assetId": "tall-a", "animationFamily": "idle", "accessibilityLabel": "Lamp"},
            {"objectId": "beacon.cistern", "assetId": "tall-b", "animationFamily": "idle", "accessibilityLabel": "Cistern"}],
          "effects": []},
        "drawable": ["walker/walk", "tall-a/idle", "tall-b/idle"],
        "activity": {"families": [], "moving": "idle", "shelter": "idle", "arrived": "idle", "seeking": "idle"}
      }]
    }`,
      );
      const shell = JSON.parse(
        await readFile(path.join(external, "external pack/shell.json"), "utf8"),
      );
      shell.name = "External Fixture";
      shell.wordmark = "External Fixture";
      shell.scene.atlases = true;
      await writeFile(path.join(external, "shell.json"), JSON.stringify(shell));
      at.step = "build the paged world";
      const reviewed = await buildPagedWorld(path.join(external, "world"));
      expect(
        JSON.parse(await readFile(path.join(reviewed, "atlases.json"), "utf8")).atlases,
      ).toEqual(["sheet", "sheet-page-2", "walker", "walker-page-2"]);
      await writeFile(path.join(reviewed, "fixture.txt"), "external fixture asset\n");
      at.step = "refuse invalid arguments";
      const args = ["--pack", "external pack", "--shell", "shell.json", "--assets", reviewed];
      for (const invalid of [
        args.slice(0, 2),
        [...args, "--pack", "external pack"],
        [...args, "--unknown", "x"],
        ["--pack", "missing", ...args.slice(2)],
      ]) {
        const refused = spawnSync(process.execPath, [launcher, ...invalid], {
          cwd: external,
          encoding: "utf8",
          timeout: 30_000,
        });
        expect(refused.status, refused.stderr).toBe(2);
        expect(refused.stderr).toContain("Usage:");
        expect(refused.stdout).toBe("");
      }
      at.step = "dev:world prints its URL and credential";
      session = spawn(process.execPath, [launcher, ...args], {
        cwd: external,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      exited = new Promise((resolve) => session.on("exit", (code) => resolve(code)));
      const printed = new Promise((resolve) => {
        const read = (chunk) => {
          output += chunk;
          const url = /Open: +(\S+)/u.exec(output)?.[1];
          const credential = /credential "([^"]+)"/u.exec(output)?.[1];
          if (url && credential) resolve({ url: new URL(url), credential });
        };
        session.stdout.setEncoding("utf8").on("data", read);
        session.stderr.setEncoding("utf8").on("data", read);
      });
      const { url, credential } = await Promise.race([
        printed,
        exited.then((code) =>
          Promise.reject(new Error(`external session exited ${code}\n${output}`)),
        ),
      ]);
      expect(output).toContain("Living world: clockgrove.test-world@1.2.0");
      expect(await fetch(new URL("/fixture.txt", url)).then((response) => response.text())).toBe(
        "external fixture asset\n",
      );
      const directory = await fetch(new URL("/v1/runtime/world-directory", url), {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ version: 1 }),
      }).then((response) => response.json());
      const [{ tenantId, worldId, timelineId, spaceId }] = directory.entries;
      expect([directory.entries.length, url.pathname, credential]).toEqual([
        1,
        `/worlds/${tenantId}/${worldId}/${timelineId}/${spaceId}`,
        "hall-observer",
      ]);
      // Issue 153: the same session under WebGPU and forced WebGL2, both on SwiftShader, as the
      // golden suite runs them. A route rewrites the served renderer module to force the backend and
      // expose the adapter, whose texture accounting must sum every page against the budgets.
      const { budgets } = JSON.parse(
        await readFile(path.join(root, "apps/web/scene-budgets.json"), "utf8"),
      );
      let pageBytes = 0;
      for (const name of ["sheet", "sheet-page-2", "walker", "walker-page-2"]) {
        const png = await readFile(path.join(reviewed, `${name}.png`));
        pageBytes += png.readUInt32BE(16) * png.readUInt32BE(20) * 4;
      }
      expect([pageBytes, pageBytes <= budgets.atlasTextureBytes.limit]).toEqual([17_040_000, true]);
      browser = await chromium.launch({ headless: true, args: GPU_FLAGS });
      for (const backend of ["webgpu", "webgl2"]) {
        at.step = `${backend}: sign in and arrive`;
        const page = await browser.newPage();
        await page.route(/\/src\/renderer\.ts(\?.*)?$/u, async (route) => {
          const response = await route.fetch();
          const code = await response.text();
          const create = "new THREE.WebGPURenderer({";
          await route.fulfill({
            response,
            body: `${backend === "webgl2" ? code.replace(create, `${create} forceWebGL: true,`) : code}
const load = ThreeWorldSceneAdapter.prototype.loadSnapshot;
ThreeWorldSceneAdapter.prototype.loadSnapshot = function (...args) { globalThis.hallAdapter = this; return load.apply(this, args); };`,
          });
        });
        const snapshots = [];
        const requested = new Set();
        page.on("request", (request) => requested.add(new URL(request.url()).pathname));
        page.on("websocket", (socket) => {
          if (new URL(socket.url()).pathname === "/v1/projection")
            socket.on("framereceived", ({ payload }) =>
              snapshots.push(JSON.parse(String(payload))),
            );
        });
        await page.goto(url.toString());
        expect(await page.title()).toBe("External Fixture");
        await page.getByLabel("Local session credential").fill(credential);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await page.getByText(/^Arrival: (text )?scene ready at revision /u).waitFor();
        expect(await page.getByText(/^Arrival: /u).textContent()).toBe(
          "Arrival: scene ready at revision 0.",
        );
        expect(
          snapshots.find((message) => message.type === "snapshot").payload.presentationBindings,
        ).toMatchObject(STRIPS.map(([assetId, animationFamily]) => ({ assetId, animationFamily })));
        // The shell loads every page the index lists and draws each page's strip in its colour. Every
        // sample shows all three, and the walk's square reaches all 14 positions: each frame's own rect
        // on its own page, across both wrapped rows and onto the continuation page.
        for (const name of ["sheet", "sheet-page-2", "walker", "walker-page-2"])
          for (const file of ["atlases.json", `${name}.animations.json`, `${name}.png`])
            expect(requested).toContain(`/${file}`);
        at.step = `${backend}: sample every walk frame`;
        const walked = new Set();
        for (let sample = 0; sample < 200 && walked.size < 14; sample++) {
          const shot = (await page.locator("canvas").screenshot()).toString("base64");
          const [magenta, cyan, blue, left] = await page.evaluate(async (encoded) => {
            const image = new Image();
            image.src = `data:image/png;base64,${encoded}`;
            await image.decode();
            const context = Object.assign(document.createElement("canvas"), {
              width: image.width,
              height: image.height,
            }).getContext("2d");
            context.drawImage(image, 0, 0);
            const { data } = context.getImageData(0, 0, image.width, image.height);
            const found = [0, 0, 0, image.width];
            for (let i = 0; i < data.length; i += 4) {
              const [r, g, b] = data.subarray(i, i + 3);
              if (r > 2 * g + 40 && b > 2 * g + 40) {
                found[0]++;
                found[3] = Math.min(found[3], (i / 4) % image.width);
              } else if (g > 2 * r + 40 && b > 2 * r + 40) found[1]++;
              else if (b > 2 * (r + g) + 40) found[2]++;
            }
            return found;
          }, shot);
          expect(
            [magenta, cyan, blue].every((count) => count >= 1200),
            `${backend}: ${magenta} ${cyan} ${blue}`,
          ).toBe(true);
          walked.add(left);
        }
        expect([backend, walked.size]).toEqual([backend, 14]);
        const measured = await page.evaluate(() => {
          const { backend, metrics } = globalThis.hallAdapter;
          return { backend, textureBytes: metrics.textureBytes, atlas: metrics.atlasTextureBytes };
        });
        expect(measured).toMatchObject({ backend, atlas: pageBytes });
        expect(measured.textureBytes).toBeLessThanOrEqual(budgets.textureBytes.limit);
        // #266: each strip's anchor is 1 px above its bottom edge. The sprite keeps that bottom row,
        // gains a row at the anchor, and lays the pixels below the anchor on the floor (√3 of depth
        // per unit down the screen), 0.5 units off it.
        const sprites = await page.evaluate(() => {
          const adapter = globalThis.hallAdapter;
          return [...adapter.drawn.values()]
            .filter((drawn) => drawn.key)
            .map(({ key, body }) => {
              const animation = adapter.atlas.get(key);
              const height = animation.frames[0].height / (animation.density ?? 1);
              const position = body.geometry.getAttribute("position");
              const ys = Array.from({ length: position.count }, (_, i) => position.getY(i));
              let floorError = 0;
              for (let i = 0; i < position.count; i++)
                floorError = Math.max(
                  floorError,
                  Math.abs(position.getZ(i) - (Math.max(0, -ys[i]) * Math.sqrt(3) + 0.5)),
                );
              const bottom = Math.min(...ys) - (animation.anchor.y - height);
              return {
                key,
                bottom: Math.round(bottom * 1e4) / 1e4 + 0,
                anchored: ys.includes(0),
                below: Math.min(...ys) < 0,
                floor: floorError < 1e-4,
              };
            });
        });
        expect(sprites.map(({ key }) => key).sort()).toEqual([
          "tall-a/idle",
          "tall-b/idle",
          "walker/walk",
        ]);
        for (const sprite of sprites)
          expect(sprite).toMatchObject({ bottom: 0, anchored: true, below: true, floor: true });
        await page.close();
      }
    },
    "Ctrl-C stops dev:world",
    async () => {
      await browser?.close();
      if (session?.exitCode === null) process.kill(-session.pid, "SIGINT");
      if (exited) {
        const database = /creating directory (\S+)\/data/u.exec(output)?.[1];
        expect([await exited, typeof database, database && existsSync(database)]).toEqual([
          0,
          "string",
          false,
        ]);
      }
      await rm(external, { recursive: true, force: true });
    },
  );
}, 720_000);

it("captures an external world's full matrix and retains digest-specific approvals there", async () => {
  const external = await mkdtemp(path.join(tmpdir(), "clockgrove-external-captures-"));
  try {
    const pack = path.join(external, "world inputs");
    const assets = path.join(external, "static");
    const out = path.join(external, "visual");
    await cp(path.join(root, "worlds/fixture/reference"), pack, { recursive: true });
    // A 48-hour day: the HUD's face times fall at twice the fixture's simulation times.
    const sha256 = async (bytes) => createHash("sha256").update(bytes).digest("hex");
    const policyFile = path.join(pack, "resources/policies/behavior.json");
    const behavior = JSON.parse(await readFile(policyFile, "utf8"));
    const environment = behavior.policy.environment;
    for (const time of [
      environment.dayLengthMs,
      ...environment.phases.map(({ startMs }) => startMs),
    ])
      time.$bigint = String(2n * BigInt(time.$bigint));
    await writeFile(policyFile, JSON.stringify(behavior));
    const manifest = JSON.parse(await readFile(path.join(pack, "manifest.json"), "utf8"));
    manifest.policies.find(({ path }) => path === "policies/behavior.json").sha256 = await sha256(
      await readFile(policyFile),
    );
    await writeFile(path.join(pack, "manifest.json"), JSON.stringify(manifest));
    const preview = await previewSeedProjection(sdkSource(await readPackDirectory(pack)), {
      sha256,
    });
    expect(preview.ok).toBe(true);
    manifest.expectedSeedProjectionHash = preview.value.actual;
    await writeFile(path.join(pack, "manifest.json"), JSON.stringify(manifest));
    await mkdir(assets);
    await writeFile(
      path.join(pack, "runtime.json"),
      JSON.stringify({
        presentationVersion: 1,
        presentations: [
          {
            presentation: {
              presentationVersion: 1,
              assetManifestVersion: 2,
              pack: { id: "clockgrove.fixture-hall", version: "1.6.0" },
              bindings: [
                {
                  objectId: "fixture.keeper",
                  assetId: "external-subject",
                  animationFamily: "idle",
                  accessibilityLabel: "External subject",
                },
              ],
              effects: [],
            },
            drawable: ["external-subject/idle"],
            activity: {
              families: [],
              moving: "idle",
              shelter: "idle",
              arrived: "idle",
              seeking: "idle",
            },
          },
        ],
      }),
    );
    const shell = JSON.parse(await readFile(path.join(root, "worlds/fixture/shell.json"), "utf8"));
    shell.name = "External capture fixture";
    shell.wordmark = "External capture fixture";
    shell.tokens = { "--cg-v1-bg": "#123abc" };
    shell.scene.atlases = true;
    await writeFile(path.join(external, "shell.json"), JSON.stringify(shell));
    const atlas = JSON.parse(
      await readFile(
        path.join(root, "worlds/fixture/assets/reviewed/fixture-world.animations.json"),
        "utf8",
      ),
    );
    atlas.animations = atlas.animations
      .filter(({ assetId, animationFamily }) => assetId === "keeper" && animationFamily === "idle")
      .map((animation) => ({
        ...animation,
        assetId: "external-subject",
        accessibilityLabel: "External subject",
      }));
    await cp(
      path.join(root, "worlds/fixture/assets/reviewed/fixture-world.png"),
      path.join(assets, "external-atlas.png"),
    );
    atlas.atlasId = "external-atlas";
    atlas.image.sha256 = await sha256(await readFile(path.join(assets, "external-atlas.png")));
    await writeFile(path.join(assets, "external-atlas.animations.json"), JSON.stringify(atlas));
    await writeFile(
      path.join(assets, "atlases.json"),
      JSON.stringify({ assetManifestVersion: 2, atlases: ["external-atlas"] }),
    );
    // Generate the composition outside the checkout; this world has no package manager installation.
    const launcher = path.join(root, "scripts/capture-world.mjs");
    const args = [
      "--pack",
      pack,
      "--shell",
      path.join(external, "shell.json"),
      "--assets",
      assets,
      "--out",
      out,
      "--actor",
      "fixture.keeper",
      "--object",
      "fixture.den",
    ];
    for (const invalid of [
      [],
      [...args, "--pack", pack],
      [...args, "--unknown", "x"],
      ["--pack", path.join(external, "missing"), ...args.slice(2)],
    ]) {
      const refused = spawnSync(process.execPath, [launcher, ...invalid], {
        cwd: assets,
        encoding: "utf8",
        timeout: 30_000,
      });
      expect([refused.status, refused.stdout], refused.stderr).toEqual([2, ""]);
      expect(refused.stderr).toContain("Usage:");
    }
    // SIGTERM mid-capture: the run stops and removes its PostgreSQL cluster and processes.
    const scratch = path.join(external, "tmp");
    const partial = path.join(external, "interrupted");
    await mkdir(scratch);
    const stopping = spawn(process.execPath, [launcher, ...args.slice(0, 6), "--out", partial], {
      cwd: assets,
      env: { ...process.env, TMPDIR: scratch },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let log = "";
    stopping.stderr.setEncoding("utf8").on("data", (chunk) => {
      log += chunk;
    });
    const stopped = new Promise((resolve) => stopping.on("exit", (code) => resolve(code)));
    const alive = (pid) => {
      try {
        return process.kill(pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") return false;
        throw error;
      }
    };
    let cluster;
    await expect
      .poll(
        async () => {
          const files = await readdir(scratch, { recursive: true }).catch(() => []);
          const lock = files.find((file) => path.basename(file) === "postmaster.pid");
          const pid =
            lock && Number((await readFile(path.join(scratch, lock), "utf8")).split("\n")[0]);
          const pngs = (await readdir(partial).catch(() => [])).filter((file) =>
            file.endsWith(".png"),
          );
          if (pid && alive(pid) && pngs.length > 0)
            cluster = {
              pid,
              data: path.join(scratch, path.dirname(lock)),
              run: lock.split("/")[0],
            };
          return cluster !== undefined;
        },
        { timeout: 240_000, interval: 500 },
      )
      .toBe(true);
    // Every process the run started carries its marker, whatever its process group.
    const owned = async () => {
      const marker = `CLOCKGROVE_CAPTURE_RUN=${cluster.run}`;
      const environs = await Promise.all(
        (await readdir("/proc"))
          .filter((name) => /^\d+$/u.test(name))
          .map((name) => readFile(`/proc/${name}/environ`, "latin1").catch(() => "")),
      );
      return environs.filter((environ) => environ.split("\0").includes(marker)).length;
    };
    expect([alive(cluster.pid), existsSync(cluster.data), (await owned()) > 0]).toEqual([
      true,
      true,
      true,
    ]);
    stopping.kill("SIGTERM");
    expect(await stopped, log).toBe(143);
    expect([
      alive(cluster.pid),
      existsSync(cluster.data),
      await readdir(scratch),
      await owned(),
    ]).toEqual([false, false, [], 0]);
    // Two native backend runs use the existing 240 s journey bound each, plus launcher teardown.
    const { stdout } = await promisify(execFile)(process.execPath, [launcher, ...args], {
      cwd: assets,
      timeout: 540_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const result = JSON.parse(stdout.trim().split("\n").at(-1));
    expect(result.status).toBe("ok");
    const states = [
      "daylight-dry",
      "dusk-rain-low",
      "dusk-rain-medium",
      "dusk-rain-high",
      "dusk-rain",
      "night-rain-low",
      "night-rain-medium",
      "night-rain-high",
      "selected-actor-rail",
      "event-why-inspector",
      "selected-inspectable-object",
      "disconnected-recovering",
      "text-access",
    ];
    const viewports = [
      { width: 1536, height: 864 },
      { width: 1280, height: 720 },
      { width: 390, height: 844 },
    ];
    const expectedFiles = ["", "webgl2/"].flatMap((prefix) =>
      states.flatMap((state) =>
        viewports.map(({ width, height }) => `${prefix}${state}@${width}x${height}.png`),
      ),
    );
    expect(result.reports.map(({ file }) => file)).toEqual(expectedFiles);
    expect(result.reports.map(({ approval }) => approval)).toEqual(
      expectedFiles.map(() => "pending-human-approval"),
    );
    const captures = JSON.parse(await readFile(path.join(out, "captures.json"), "utf8"));
    expect(captures.viewports).toEqual(viewports);
    expect(captures.rendererBackends).toEqual(["webgpu", "webgl2"]);
    expect(captures.browserShell).toEqual({
      title: "External capture fixture",
      tokens: { "--cg-v1-bg": "#123abc" },
    });
    expect(captures.browserAssets).toEqual({
      pages: 1,
      animations: ["external-subject/idle"],
    });
    expect([captures.actor, captures.object, captures.dayLengthMs]).toEqual([
      "fixture.keeper",
      "fixture.den",
      "172800000",
    ]);
    for (const report of result.reports) {
      const bytes = await readFile(path.join(out, report.file));
      expect(report.sha256).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);
      expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([
        report.viewport.width,
        report.viewport.height,
      ]);
    }
    expect(existsSync(path.join(external, "node_modules"))).toBe(false);
    const approvalsFile = path.join(out, "approved-captures.json");
    expect(JSON.parse(await readFile(approvalsFile, "utf8")).approvals).toEqual([]);
    const first = result.reports[0];
    const approval = { approvals: [{ file: first.file, sha256: first.sha256 }] };
    await writeFile(approvalsFile, JSON.stringify(approval));
    const { readCaptureApprovals } = await import(
      pathToFileURL(path.join(root, "scripts/capture-world-report.mjs")).href
    );
    expect((await readCaptureApprovals(out))[0].approval).toBe("approved");
    await writeFile(
      path.join(out, first.file),
      Buffer.concat([await readFile(path.join(out, first.file)), Buffer.from("changed capture")]),
    );
    expect((await readCaptureApprovals(out))[0].approval).toBe("changed-needs-human-approval");
    expect(JSON.parse(await readFile(approvalsFile, "utf8"))).toEqual(approval);
  } finally {
    await rm(external, { recursive: true, force: true });
  }
  // The interrupted run's 240 s bound and the full run's 540 s launcher bound, plus teardown.
}, 840_000);
