import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { afterAll, expect, it } from "vitest";
import {
  advanceCommand,
  provisionTestWorld,
  truthOf,
} from "../../apps/runtime/test/world-fixture.ts";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "../../apps/runtime/test/world-owner/native-harness.ts";
import { createServer } from "../../apps/web/node_modules/vite/dist/node/index.js";
import { worldRoutePath } from "../../apps/web/src/world-route.ts";
import { decodeLivingScene } from "../../packages/contracts/src/index.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const external = process.env.CLOCKGROVE_CAPTURE_PACK !== undefined;
const pack = process.env.CLOCKGROVE_CAPTURE_PACK ?? "fixture/reference";
const FILE = "tests/visual/golden-states.journey.browser.test.mjs";
/** Wave 4 plan §15.3: two desktop layouts and one narrow layout (390×844, a phone portrait). */
const VIEWPORTS = [
  { width: 1536, height: 864 },
  { width: 1280, height: 720 },
  { width: 390, height: 844 },
];
// The capture command and Wave 4 qualification record the whole matrix; a CI run checks the
// states at one desktop viewport, without the per-tier captures.
const MATRIX =
  external ||
  process.env.CLOCKGROVE_CAPTURE_OUT !== undefined ||
  process.env.CLOCKGROVE_WAVE4_EVIDENCE !== undefined;
const CAPTURE_VIEWPORTS = MATRIX ? VIEWPORTS : [VIEWPORTS[1]];
// Owner findings on #74 (2026-11-08): Vulkan and ANGLE are required for SwiftShader swap chains.
const GPU_FLAGS = [
  "--enable-unsafe-webgpu",
  "--enable-unsafe-swiftshader",
  "--use-webgpu-adapter=swiftshader",
  "--use-angle=swiftshader",
  "--enable-features=Vulkan",
  "--use-vulkan=swiftshader",
];
// #207: subpixel (LCD) text antialiasing paints a colour fringe one pixel outside a glyph's box,
// beyond the rect Chromium repaints when that text moves or goes away. The fringe pixel then
// keeps whatever an earlier frame rastered there, which depends on timing: the column left of a
// text's left edge varied between runs on CI. Grayscale antialiasing stays inside the glyph's box.
const CAPTURE_FLAGS = [...GPU_FLAGS, "--disable-lcd-text"];
const BACKENDS = process.env.CLOCKGROVE_RENDERER_PROOF
  ? [process.env.CLOCKGROVE_RENDERER_PROOF]
  : ["webgpu", "webgl2"];
const TIERS = ["low", "medium", "high"];
// The shell renders each wall-clock value, such as an action's recorded-at time, in a
// `[data-wall-clock]` element; it differs on every run. The capture paints each one as a solid
// box, so a capture's hash depends only on the commit and the world. The box is as wide as its
// text in tabular numerals: a value of another length, not another time, changes the hash.
const WALL_CLOCK_MASK =
  "[data-wall-clock] { color: transparent !important; background: #ff00ff !important; font-variant-numeric: tabular-nums !important; }";
// scripts/capture-world.mjs asks a run to stop by creating this file. Vitest exits at once on a
// signal, so the run stops itself instead and tears down as it does after a failure.
const STOP_FILE = process.env.CLOCKGROVE_CAPTURE_STOP;
const throwIfStopped = () => {
  if (STOP_FILE !== undefined && existsSync(STOP_FILE)) throw new Error("Capture run stopped");
};
/** The client measurement fields (apps/web/src/measurements.ts): opaque IDs and categories only. */
const MEASUREMENT_FIELDS = [
  "name",
  "category",
  "value",
  "release",
  "worldPack",
  "worldId",
  "assetHash",
];

/** PNG signature, then IHDR width and height (big-endian) at bytes 16 and 20. */
function pngSize(bytes) {
  expect(bytes.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

// issue 814: the §15.3 golden states at each matrix viewport, captured with their SHA-256 for the Wave 4
// manifest, which compares them with human approvals; the journey itself asserts state, not pixels.
const captureGoldenStates = async (backend) => {
  throwIfStopped();
  if (!isNativeWorldOwnerChild()) {
    const previous = process.env.CLOCKGROVE_RENDERER_PROOF;
    process.env.CLOCKGROVE_RENDERER_PROOF = backend;
    try {
      await runNativeWorldOwnerProcess(FILE, pack, {
        vitestConfig: "tests/ci/vitest.browser.config.ts",
        timeoutMs: 210_000,
        inheritOutput: true,
        prepare: (fixture) =>
          truthOf(fixture)(
            `UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe','runtime:world-inspect','runtime:world-command'] WHERE principal_id='principal-runtime';
          UPDATE clockgrove_auth.session SET token='hall-inspect' WHERE token='local-reader-session'`,
          ),
      });
    } finally {
      if (previous === undefined) delete process.env.CLOCKGROVE_RENDERER_PROOF;
      else process.env.CLOCKGROVE_RENDERER_PROOF = previous;
    }
    return;
  }
  await withNativeWorldOwner(async (native) => {
    const { fixture, world } = native;
    const provisioned = await provisionTestWorld(fixture, world, "principal-runtime");
    const scope = {
      ...provisioned.partition.target,
      spaceId: provisioned.partition.route.spaceId,
    };
    const truth = truthOf(fixture);
    // The HUD shows a 24-hour face scaled from the world's day length (apps/web/src/hud.tsx), so
    // each state's time is a face time on the selected world's day.
    const dayLength = world.behavior.policy.environment?.dayLengthMs;
    if (dayLength === undefined)
      throw new Error("Capture states need a world clock: the behavior policy has no environment");
    const face = (time) => {
      const minutes = ((time % dayLength) * 1440n) / dayLength;
      return `${(minutes / 60n).toString().padStart(2, "0")}:${(minutes % 60n).toString().padStart(2, "0")}`;
    };
    const revision = async () =>
      BigInt(
        await truth(
          `SELECT revision FROM clockgrove.partition_states WHERE partition_id = '${provisioned.partition.route.partitionId}'`,
        ),
      );
    const scene = async () =>
      decodeLivingScene(
        (await native.request("/v1/runtime/scene", { version: 1, ...scope }, "hall-inspect")).body,
      );
    const commit = async (command) => {
      const { status, body } = await native.submit(command, {}, "hall-inspect");
      expect(status, JSON.stringify(body)).toBe(200);
    };
    /** Advances to the next face time `hour`:`minute` and returns the face the HUD must show. */
    const advanceTo = async (key, hour, minute = 0n) => {
      throwIfStopped();
      const now = BigInt((await scene()).simulationTime);
      const day = now - (now % dayLength);
      // Rounded up, so the HUD's rounded-down face reads exactly this minute.
      let target = day + ((hour * 60n + minute) * dayLength + 1439n) / 1440n;
      if (external && target < now) target += dayLength;
      if (target > now)
        await commit({
          ...advanceCommand(world, key, target, await revision(), {
            maxInputs: 1024,
            maxEvents: 4096,
          }),
        });
      return face(target);
    };
    const evidenceRoot =
      process.env.CLOCKGROVE_CAPTURE_OUT ??
      (process.env.CLOCKGROVE_WAVE4_EVIDENCE === undefined
        ? await mkdtemp(path.join(os.tmpdir(), "clockgrove-wave4-visual-"))
        : path.join(process.env.CLOCKGROVE_WAVE4_EVIDENCE, "visual"));
    const out = backend === "webgpu" ? evidenceRoot : path.join(evidenceRoot, "webgl2");
    await mkdir(out, { recursive: true });
    if (!external)
      process.env.CLOCKGROVE_WORLD_SHELL = path.join(root, "worlds/fixture/reference/shell.json");
    const visible = new Set((await scene()).entities.map(({ objectId }) => objectId));
    const entities = world.birth.state.entities.filter(({ objectId }) => visible.has(objectId));
    const actorId = external
      ? (process.env.CLOCKGROVE_CAPTURE_ACTOR ?? entities.find((entity) => entity.needs)?.objectId)
      : "fixture.keeper";
    const objectId = external
      ? (process.env.CLOCKGROVE_CAPTURE_OBJECT ??
        entities.find((entity) => !entity.needs && entity.objectId !== actorId)?.objectId)
      : "fixture.den";
    for (const id of [actorId, objectId])
      if (!id || !entities.some((entity) => entity.objectId === id))
        throw new Error(
          `Capture selection is absent from the world: ${id ?? "supply --actor and --object"}`,
        );
    const server = await createServer({
      root: path.join(root, "apps/web"),
      configFile: path.join(root, "apps/web/vite.config.ts"),
      server: {
        host: "127.0.0.1",
        port: 0,
        proxy: { "/v1": { target: await native.origin(), ws: true } },
      },
      plugins: [
        {
          name: "expose-client-measurements",
          transform(code, id) {
            if (id.split("?")[0] === path.join(root, "apps/web/src/renderer.ts"))
              return {
                code: `${backend === "webgl2" ? code.replace("new THREE.WebGPURenderer({", "new THREE.WebGPURenderer({ forceWebGL: true,") : code}\nconst load = ThreeWorldSceneAdapter.prototype.loadSnapshot;\nThreeWorldSceneAdapter.prototype.loadSnapshot = function (...args) { globalThis.hallAdapter = this; return load.apply(this, args); };`,
                map: null,
              };
            if (id.split("?")[0] === path.join(root, "apps/web/src/measurements.ts"))
              return {
                code: `${code}\nglobalThis.hallMeasurements = clientMeasurements;`,
                map: null,
              };
          },
        },
      ],
    });
    let browser;
    let stopped = false;
    // A stop request closes the browser, so a pending page wait fails now rather than at its timeout.
    const watch = setInterval(() => {
      if (!stopped && STOP_FILE !== undefined && existsSync(STOP_FILE)) {
        stopped = true;
        browser?.close().catch(() => undefined);
      }
    }, 250);
    try {
      throwIfStopped();
      await server.listen();
      const { port } = server.httpServer.address();
      browser = await chromium.launch({ headless: true, args: CAPTURE_FLAGS });
      throwIfStopped();
      const vitals = [];
      const open = async (viewport, text, missingAtlas = false) => {
        const page = await browser.newPage({
          viewport,
          deviceScaleFactor: 1,
          reducedMotion: "reduce",
        });
        await page.addInitScript(() => {
          globalThis.WebSocket = class extends WebSocket {
            constructor(...args) {
              super(...args);
              if (new URL(this.url).pathname === "/v1/projection")
                globalThis.hallSceneSocket = this;
            }
          };
        });
        // Text-access mode is the shell without its renderer.
        if (text)
          await page.route(
            (url) => url.pathname === "/src/renderer.ts",
            (route) => route.abort(),
          );
        // §16 asset 404: the reviewed atlas is missing behind a loaded renderer.
        if (missingAtlas)
          await page.route(
            (url) => url.pathname === "/fixture-world.png",
            (route) => route.fulfill({ status: 404 }),
          );
        await page.goto(`http://127.0.0.1:${port}/`);
        await page.getByLabel("Local session credential").fill("hall-inspect");
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        if (external) await page.locator("select#world").selectOption(worldRoutePath(scope));
        else
          await page
            .getByLabel("World", { exact: true })
            .selectOption({ label: `${scope.worldId} / ${scope.spaceId}` });
        await page
          .getByText(
            text || missingAtlas
              ? /^Arrival: text scene ready at revision /
              : /^Arrival: scene ready at revision /u,
          )
          .waitFor();
        if (!text && !missingAtlas)
          expect(await page.evaluate(() => globalThis.hallAdapter.tier)).toBe("low");
        // Web Vitals the arrival produced (§19): paint, layout shift and first byte, from the page's
        // own buffered performance entries.
        vitals.push({
          viewport,
          text,
          ...(await page.evaluate(
            () =>
              new Promise((resolve) => {
                const result = { cls: 0 };
                new PerformanceObserver((list) => {
                  for (const entry of list.getEntries()) result.lcpMs = entry.startTime;
                }).observe({ type: "largest-contentful-paint", buffered: true });
                new PerformanceObserver((list) => {
                  for (const entry of list.getEntries())
                    if (!entry.hadRecentInput) result.cls += entry.value;
                }).observe({ type: "layout-shift", buffered: true });
                result.ttfbMs = performance.getEntriesByType("navigation")[0]?.responseStart;
                result.fcpMs = performance.getEntriesByName("first-contentful-paint")[0]?.startTime;
                setTimeout(() => resolve(result), 100);
              }),
          )),
        });
        return page;
      };
      const shellInput = external
        ? JSON.parse(await readFile(process.env.CLOCKGROVE_WORLD_SHELL, "utf8"))
        : undefined;
      const pages = [];
      for (const viewport of CAPTURE_VIEWPORTS) pages.push(await open(viewport, false));
      const browserShell = external
        ? await pages[0].evaluate(
            (tokens) => ({
              title: document.title,
              tokens: Object.fromEntries(
                Object.keys(tokens).map((name) => [
                  name,
                  getComputedStyle(document.documentElement).getPropertyValue(name).trim(),
                ]),
              ),
            }),
            shellInput.tokens,
          )
        : undefined;
      const browserAssets = external
        ? await pages[0].evaluate(() => ({
            pages: globalThis.hallAdapter.atlasTextures.length,
            animations: [...globalThis.hallAdapter.atlas.keys()].sort(),
          }))
        : undefined;
      const captures = [];
      // Pages whose clock a state holds (Playwright's page.clock); only the capture advances it.
      const held = new Set();
      const capture = async (state, page, check) => {
        throwIfStopped();
        // A check may name the region its state is about; the capture frames it, else the page top.
        const region = await check(page);
        // The HUD clock and the feed come from the world-status read, which follows the committed
        // revision on its own interval: the capture waits until a read has landed and caught up.
        // `aria-busy` is false before the first read and after a failed one too, so the clock must
        // also show a day and time, never "Clock loading", "Clock unavailable" or "…, updating".
        if ((await clock(page).count()) > 0)
          await expect
            .poll(async () => [
              await clock(page).getAttribute("aria-busy"),
              /^Day \d+, \d{2}:\d{2}$/u.test(
                await clock(page).locator(".rw-clock-time").innerText(),
              ),
            ])
            .toEqual(["false", true]);
        // The region's offset follows the content above it, such as the live changes log, whose
        // entries depend on how the run's commits fell into its announcement interval. Scrolling
        // stops on whole pixels, so a fractional offset would move the framed text by a pixel: the
        // scene column's padding first takes the region to a whole pixel, until the capture ends.
        // Its left edge is already whole: the shell rounds the feed width and the rail track.
        if (region)
          expect(
            await region.evaluate((element) => {
              element.scrollIntoView({ block: "start" });
              const top = element.getBoundingClientRect().top;
              const column = element.closest(".rw-main");
              if (column && top !== Math.ceil(top)) {
                column.style.paddingTop = `calc(${getComputedStyle(column).paddingTop} + ${Math.ceil(top) - top}px)`;
                element.scrollIntoView({ block: "start" });
              }
              const box = element.getBoundingClientRect();
              return [box.top, box.left];
            }),
            `${state}: framed on a whole pixel`,
          ).toSatisfy((edges) => edges.every(Number.isInteger));
        // Two animation frames let the canvas present the committed state before the capture. The
        // window scrolls the narrow layout and the scene column scrolls the desktop frame.
        await page.evaluate((framed) => {
          if (!framed)
            for (const scroller of [
              document.scrollingElement,
              ...document.querySelectorAll(".rw-main"),
            ])
              scroller.scrollTo(0, 0);
          globalThis.hallPresented = new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
        }, region !== undefined);
        // A held page clock runs only those two frames (16 ms each), so no page timer runs late.
        if (held.has(page)) await page.clock.runFor(50);
        await page.evaluate(() => globalThis.hallPresented);
        // Nothing passes under the HUD: the scene column starts below it and either clips its own
        // scrolling content (the desktop frame) or scrolls the HUD away with it (the narrow page).
        // A framed region's top edge is the region itself, never the HUD or anything over it.
        expect(
          await page.evaluate(
            (framed) => {
              const hud = document.querySelector(".rw-hud");
              const main = document.querySelector(".rw-main");
              const box = framed?.getBoundingClientRect();
              return [
                main.getBoundingClientRect().top >= hud.getBoundingClientRect().bottom,
                getComputedStyle(hud).position === "static" ||
                  getComputedStyle(main).overflowY !== "visible",
                framed === null ||
                  framed.contains(
                    document.elementFromPoint(box.left + box.width / 2, Math.max(box.top, 0) + 1),
                  ),
              ];
            },
            region ? await region.elementHandle() : null,
          ),
          `${state}: clear of the HUD`,
        ).toEqual([true, true, true]);
        const bytes = await page.screenshot({
          animations: "disabled",
          caret: "hide",
          style: WALL_CLOCK_MASK,
        });
        if (region)
          await page.evaluate(() => {
            for (const column of document.querySelectorAll(".rw-main"))
              column.style.paddingTop = "";
          });
        const viewport = page.viewportSize();
        expect(pngSize(bytes)).toEqual(viewport);
        const file = `${state}@${viewport.width}x${viewport.height}.png`;
        await writeFile(path.join(out, file), bytes);
        captures.push({
          state,
          viewport,
          file,
          sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
          bytes: bytes.length,
          announced: await page.getByText(/^Observation: /u).textContent(),
        });
      };
      const each = async (state, check) => {
        for (const page of pages) await capture(state, page, check);
      };
      const clock = (page) => page.getByRole("region", { name: "World clock" });
      const living = (page) => page.getByRole("region", { name: "Living scene" });
      const rail = (page) => page.getByRole("region", { name: "Entity rail" });
      // Below the desktop breakpoint the rail is a collapsed sheet (§4.4); the capture opens it.
      const openRail = async (page) => {
        const opener = rail(page).getByRole("button", { name: "Open entity rail" });
        if ((await opener.count()) > 0) await opener.click();
      };
      const selected = (page) => page.getByRole("region", { name: "Selected entity", exact: true });

      const externalWeather = async (key, rainIntensity) => {
        if (external && (await scene()).weather.rainIntensity !== rainIntensity) {
          await commit({
            ...advanceCommand(world, key, 0n, await revision()),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity },
          });
        }
      };
      const noon = await advanceTo("visual-daylight", 12n);
      await externalWeather("visual-dry", 0);
      const daylight = await scene();
      await each("daylight-dry", async (page) => {
        await living(page)
          .getByText(`Canonical revision: ${daylight.revision}`, { exact: true })
          .waitFor();
        await living(page).getByText("Rain intensity: 0", { exact: true }).waitFor();
        await clock(page)
          .getByText(new RegExp(`^Day \\d+, ${noon}$`, "u"))
          .waitFor();
      });

      const tierComparisons = [];
      const captureTiers = async (state, hour, minute = 0n) => {
        const time = await advanceTo(`visual-${state}-tiers`, hour, minute);
        await externalWeather(`visual-${state}-rain`, 9000);
        const committed = await scene();
        for (const tier of TIERS) {
          await each(`${state}-rain-${tier}`, async (page) => {
            await living(page)
              .getByText(`Canonical revision: ${committed.revision}`, { exact: true })
              .waitFor();
            // The clock reads the committed time, not an earlier one marked updating.
            await clock(page)
              .getByText(new RegExp(`^Day \\d+, ${time}$`, "u"))
              .waitFor();
            await page.evaluate((quality) => globalThis.hallAdapter.setQuality(quality), tier);
            return living(page);
          });
          for (const page of pages) {
            if (external) {
              const actual = await page.evaluate(() => ({
                backend: globalThis.hallAdapter.backend,
                api:
                  globalThis.hallAdapter.backend === "webgpu"
                    ? globalThis.hallAdapter.renderer.backend.isWebGPUBackend === true
                    : globalThis.hallAdapter.renderer.getContext() instanceof
                      WebGL2RenderingContext,
              }));
              expect(actual).toEqual({ backend, api: true });
              tierComparisons.push({ state, tier, viewport: page.viewportSize(), ...actual });
              continue;
            }
            // Render and read in the same task: a locator screenshot can include a fixed
            // DOM header or change hover while scrolling the canvas into view on the phone layout.
            const canvasPixels = async () =>
              Buffer.from(
                await page.evaluate(() => {
                  const adapter = globalThis.hallAdapter;
                  if (adapter.composer) adapter.composer.render();
                  else adapter.renderer.render(adapter.scene, adapter.camera);
                  return adapter.renderer.domElement.toDataURL("image/png").split(",")[1];
                }),
                "base64",
              );
            const first = await canvasPixels();
            await page.evaluate(
              () =>
                new Promise((resolve) =>
                  requestAnimationFrame(() => requestAnimationFrame(resolve)),
                ),
            );
            const held = await canvasPixels();
            // Reduced motion freezes every tier's wind, rain, sprite frames and light modulation.
            expect(held.equals(first), `${state}/${tier}: frozen pixels`).toBe(true);
            const pixels = await page.evaluate(async (encoded) => {
              const image = new Image();
              image.src = `data:image/png;base64,${encoded}`;
              await image.decode();
              const canvas = document.createElement("canvas");
              canvas.width = image.width;
              canvas.height = image.height;
              const context = canvas.getContext("2d");
              context.drawImage(image, 0, 0);
              const { data } = context.getImageData(0, 0, image.width, image.height);
              let warm = 0;
              let clipped = 0;
              let luminance = 0;
              for (let offset = 0; offset < data.length; offset += 4) {
                const [r, g, b] = data.subarray(offset, offset + 3);
                if (r > 80 && r > g * 1.1 && g > b * 1.1) warm += 1;
                if (r >= 250 && g >= 250 && b >= 250) clipped += 1;
                luminance += 0.2126 * r + 0.7152 * g + 0.0722 * b;
              }
              const adapter = globalThis.hallAdapter;
              const sources = adapter.effects
                .filter(({ role, sprite }) => role !== "puddle" && sprite.visible)
                .map(({ role, key, sprite }) => {
                  const animation = adapter.atlas.get(key);
                  const frame = animation.frames[0];
                  const camera = adapter.camera;
                  const left = Math.round(
                    ((sprite.position.x - animation.anchor.x - camera.position.x) *
                      camera.zoom *
                      image.width) /
                      (camera.right - camera.left) +
                      image.width / 2,
                  );
                  const top = Math.round(
                    ((-sprite.position.y - animation.anchor.y + camera.position.y) *
                      camera.zoom *
                      image.height) /
                      (camera.top - camera.bottom) +
                      image.height / 2,
                  );
                  let warmPixels = 0;
                  for (
                    let y = Math.max(0, top);
                    y <
                    Math.min(
                      image.height,
                      top +
                        (frame.height * camera.zoom * image.height) / (camera.top - camera.bottom),
                    );
                    y++
                  )
                    for (
                      let x = Math.max(0, left);
                      x <
                      Math.min(
                        image.width,
                        left +
                          (frame.width * camera.zoom * image.width) / (camera.right - camera.left),
                      );
                      x++
                    ) {
                      const offset = (y * image.width + x) * 4;
                      const [r, g, b] = data.subarray(offset, offset + 3);
                      if (r > 80 && r > g * 1.1 && g > b * 1.1) warmPixels += 1;
                    }
                  return { role, warmPixels };
                });
              return {
                warm,
                clipped,
                sources,
                meanLuminance: luminance / (image.width * image.height),
                lights: adapter.scene.children.filter((child) => child.isPointLight).length,
                backend: adapter.backend,
                textureBytes: adapter.metrics.textureBytes,
                renderSize: [
                  adapter.scenePass.renderTarget.width,
                  adapter.scenePass.renderTarget.height,
                ],
                canvasSize: [adapter.renderer.domElement.width, adapter.renderer.domElement.height],
                hostSize: [adapter.parent.clientWidth, adapter.parent.clientHeight],
                dpr: devicePixelRatio,
                litMaterials: [
                  ...new Set(
                    [
                      adapter.ground,
                      ...[...adapter.drawn.values()].map(({ body }) => body),
                      ...adapter.effects.map(({ sprite }) => sprite),
                    ].map((mesh) => mesh.material.type),
                  ),
                ],
                puddleRoughness: adapter.effects
                  .filter(({ role }) => role === "puddle")
                  .map(({ sprite }) => sprite.material.roughness ?? null),
                atlasShared: [
                  ...[...adapter.drawn.values()]
                    .filter((drawn) => drawn.key)
                    .map((drawn) => drawn.body),
                  ...adapter.effects.map(({ sprite }) => sprite),
                  ...adapter.reflections.filter((mirror) => mirror.userData.source.userData.key),
                ].every((mesh) => mesh.material.map === adapter.atlasTextures[0]),
                reflectionBlending: adapter.reflections.map((mirror) => [
                  mirror.material.transparent,
                  mirror.material.opacity,
                  adapter.effects
                    .filter(({ role }) => role === "puddle")
                    .every(({ sprite }) => sprite.renderOrder < mirror.renderOrder),
                ]),
                reflectionUvs: adapter.reflections.every((mirror) =>
                  mirror.geometry
                    .getAttribute("uv")
                    .array.every(
                      (value, index) =>
                        value === mirror.userData.source.geometry.getAttribute("uv").array[index],
                    ),
                ),
                adapter:
                  adapter.backend === "webgpu"
                    ? {
                        architecture: adapter.renderer.backend.device.adapterInfo.architecture,
                        vendor: adapter.renderer.backend.device.adapterInfo.vendor,
                        description: adapter.renderer.backend.device.adapterInfo.description,
                      }
                    : {
                        renderer: adapter.renderer
                          .getContext()
                          .getParameter(
                            adapter.renderer.getContext().getExtension("WEBGL_debug_renderer_info")
                              .UNMASKED_RENDERER_WEBGL,
                          ),
                      },
                api:
                  adapter.backend === "webgpu"
                    ? adapter.renderer.backend.isWebGPUBackend === true
                    : adapter.renderer.getContext() instanceof WebGL2RenderingContext,
              };
            }, first.toString("base64"));
            // Tuning decisions: warm pixels survive grading and no rendered pixel clips all channels
            // to white. This comparison reads the output PNG independently of the material uniforms.
            expect(pixels.backend).toBe(backend);
            if (backend === "webgpu") expect(pixels.adapter.architecture).toBe("swiftshader");
            else expect(pixels.adapter.renderer).toMatch(/SwiftShader/i);
            expect(pixels.meanLuminance).toBeGreaterThan(0);
            expect(pixels.textureBytes).toBeLessThanOrEqual(
              { low: 16, medium: 64, high: 192 }[tier] * 1024 * 1024,
            );
            const outputScale = Math.min(
              pixels.dpr,
              Math.sqrt(
                { low: 512000, medium: 1000000, high: 3000000 }[tier] /
                  (pixels.hostSize[0] * pixels.hostSize[1]),
              ),
            );
            const outputSize = pixels.hostSize.map((value) => Math.floor(value * outputScale));
            expect(pixels.canvasSize).toEqual(outputSize);
            expect(pixels.renderSize).toEqual(
              outputSize.map((value) => Math.floor(value * (tier === "low" ? 0.5 : 1))),
            );
            expect([pixels.atlasShared, pixels.reflectionUvs]).toEqual([true, true]);
            expect(pixels.reflectionBlending.length > 0).toBe(tier === "high");
            expect(pixels.reflectionBlending).toEqual(
              pixels.reflectionBlending.map(() => [true, 0.22, true]),
            );
            expect(pixels.litMaterials).toEqual([
              tier === "low" ? "MeshLambertNodeMaterial" : "MeshStandardNodeMaterial",
            ]);
            expect(pixels.puddleRoughness).toEqual(
              pixels.puddleRoughness.map(() => (tier === "low" ? null : 0.08)),
            );
            expect([pixels.api, pixels.clipped, pixels.lights]).toEqual([
              true,
              0,
              state === "night" ? 2 : 0,
            ]);
            if (state === "night") {
              expect(
                pixels.sources.map(({ role, warmPixels }) => [role, warmPixels > 0]).sort(),
              ).toEqual([
                ["lantern", true],
                ["window", true],
              ]);
            }
            tierComparisons.push({ state, tier, viewport: page.viewportSize(), ...pixels });
          }
        }
      };
      await commit({
        ...advanceCommand(world, "visual-rain", 0n, await revision()),
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: 9000 },
      });
      if (MATRIX) await captureTiers("dusk", 17n, 45n);
      const evening = await advanceTo("visual-dusk", 19n);
      await externalWeather("visual-dusk-rain", 9000);
      const dusk = await scene();
      await each("dusk-rain", async (page) => {
        await living(page)
          .getByText(`Canonical revision: ${dusk.revision}`, { exact: true })
          .waitFor();
        await living(page).getByText("Rain intensity: 9000", { exact: true }).waitFor();
        await clock(page)
          .getByText(new RegExp(`^Day \\d+, ${evening}$`, "u"))
          .waitFor();
      });

      if (MATRIX) await captureTiers("night", 22n);
      for (const night of tierComparisons.filter(({ state }) => !external && state === "night")) {
        const dusk = tierComparisons.find(
          (row) =>
            row.state === "dusk" &&
            row.tier === night.tier &&
            row.viewport.width === night.viewport.width,
        );
        expect(
          night.meanLuminance,
          `${night.tier}: night darkens the committed dusk projection`,
        ).toBeLessThan(dusk.meanLuminance);
      }
      for (const page of pages) await page.evaluate(() => globalThis.hallAdapter.setQuality("low"));

      // Keeper declares a cognitive Conversation mode, so its card names a cognitive actor (#396).
      await each("selected-actor-rail", async (page) => {
        if (external) {
          await living(page)
            .getByRole("button")
            .evaluateAll((buttons, id) => {
              const button = buttons.find((button) => button.dataset.focusKey === `entity:${id}`);
              if (!button) throw new Error(`Missing actor ${id}`);
              button.click();
            }, actorId);
        } else
          await living(page).getByRole("button", { name: "fixture.keeper", exact: true }).click();
        await openRail(page);
        if (!external)
          await expect
            .poll(() => rail(page).innerText())
            .toContain("Actor's subjective perspective");
        await selected(page)
          .getByText(/^Selected entity at canonical revision /u)
          .waitFor();
        // At the low arrival tier the scene pass is a quarter of the canvas, but the selection pill
        // and label draw in their own pass at the canvas's full resolution, so the text stays legible.
        await expect
          .poll(() =>
            page.evaluate(() => {
              const adapter = globalThis.hallAdapter;
              const labels = adapter.scene.children.filter((child) =>
                ["selection-pill", "selection-label"].includes(child.name),
              );
              const size = (target) => [target.width, target.height];
              return [
                adapter.tier,
                labels.length,
                size(adapter.scenePass.renderTarget).map(
                  (value, i) => value === Math.floor(size(adapter.labelPass.renderTarget)[i] / 2),
                ),
                size(adapter.labelPass.renderTarget).map(
                  (value, i) => value === [adapter.canvas.width, adapter.canvas.height][i],
                ),
                labels.some((label) => label.layers.test(adapter.camera.layers)),
                labels.every((label) => !adapter.scenePass._layers.test(label.layers)),
                labels.every((label) => adapter.labelPass._layers.test(label.layers)),
              ];
            }),
          )
          .toEqual(["low", 2, [true, true], [true, true], true, true, true]);
      });
      await each("event-why-inspector", async (page) => {
        await selected(page)
          .getByRole("button", { name: /^Why action / })
          .first()
          .click();
        const why = page.getByRole("region", { name: "Recorded Why" });
        await why.getByText("Recorded evidence loaded.", { exact: true }).waitFor();
        await why.getByText("Recorded command", { exact: true }).waitFor();
        expect(await why.getAttribute("aria-busy")).toBe("false");
        await why.getByRole("button", { name: "Close Why" }).waitFor();
        return why;
      });
      await each("selected-inspectable-object", async (page) => {
        // The DOM click reaches the control wherever the narrow layout scrolled it.
        await page.getByRole("button", { name: "Close Why" }).evaluate((button) => button.click());
        if (external) {
          await living(page)
            .getByRole("button")
            .evaluateAll((buttons, id) => {
              const button = buttons.find((button) => button.dataset.focusKey === `entity:${id}`);
              if (!button) throw new Error(`Missing object ${id}`);
              button.click();
            }, objectId);
        } else
          await living(page)
            .getByRole("button", { name: "fixture.den", exact: true })
            .evaluate((button) => button.click());
        await openRail(page);
        await expect.poll(() => rail(page).innerText()).toContain("Inspection from world evidence");
        await selected(page)
          .getByText(/^Selected entity at canonical revision /u)
          .waitFor();
      });
      // The live scene socket drops: the shell keeps the committed scene and says it is recovering.
      // After a backoff of at least 500 ms (half of SCENE_RECONNECT.firstDelayMs) it opens a new
      // socket, and that connection reports `connecting`, which drops the scene and the selection.
      // The page clock is held from before the drop until the shot, so the backoff cannot end
      // first, and the capture waits on the shell's scene status, not its text.
      const sceneStatus = (page) =>
        page.locator("#rw-observation-status").getAttribute("data-scene-status");
      await each("disconnected-recovering", async (page) => {
        // The installed clock runs from now, and pausing jumps it to a later instant; the jump runs
        // only page timers set since the install, before any drop.
        await page.clock.install();
        await page.clock.pauseAt(Date.now() + 1000);
        held.add(page);
        await page.evaluate(() => globalThis.hallSceneSocket.close());
        // The scene state reaches React through zero-delay timers (Query's notifications); they
        // run without moving the held clock.
        await expect
          .poll(async () => {
            await page.clock.runFor(0);
            return sceneStatus(page);
          })
          .toBe("degraded");
      });
      // Each shot showed the first recovery: even after every shot, each shell is still recovering
      // and its latest scene socket is the dropped one, so no reconnect has started.
      for (const page of pages)
        expect([
          await sceneStatus(page),
          await page.evaluate(() => globalThis.hallSceneSocket.readyState),
        ]).toEqual(["degraded", 3]);
      // A principal holds at most four scene sockets (SCENE_SOCKET_BOUNDS.perPrincipal), so each
      // canvas viewer hands in its measurements and closes before the text viewers open.
      const points = [];
      for (const page of pages.splice(0)) {
        points.push(...(await page.evaluate(() => globalThis.hallMeasurements.points())));
        await page.close();
      }
      // The missing atlas ends in the text scene with assets named, and the client reports the failure.
      if (!external) {
        const missing = await open(VIEWPORTS[1], false, true);
        await missing
          .getByText(/^Arrival: text scene ready at revision \d+; assets unavailable\.$/u)
          .waitFor();
        const failed = await missing.evaluate(() => globalThis.hallMeasurements.points());
        expect(
          ["asset_cache:failed", "client_errors:asset"].map((key) =>
            failed.some(({ name, category }) => `${name}:${category}` === key),
          ),
        ).toEqual([true, true]);
        points.push(...failed);
        await missing.close();
      }
      for (const viewport of CAPTURE_VIEWPORTS) {
        const page = await open(viewport, true);
        await capture("text-access", page, async () => {
          expect(await page.locator("canvas").count()).toBe(0);
        });
        points.push(...(await page.evaluate(() => globalThis.hallMeasurements.points())));
        await page.close();
      }
      expect(captures.map(({ state, viewport }) => `${state}@${viewport.width}`)).toEqual(
        [
          "daylight-dry",
          ...(MATRIX ? TIERS.map((tier) => `dusk-rain-${tier}`) : []),
          "dusk-rain",
          ...(MATRIX ? TIERS.map((tier) => `night-rain-${tier}`) : []),
          "selected-actor-rail",
          "event-why-inspector",
          "selected-inspectable-object",
          "disconnected-recovering",
          "text-access",
        ].flatMap((state) => CAPTURE_VIEWPORTS.map(({ width }) => `${state}@${width}`)),
      );

      // §17: the client recorded what this journey exercised, with opaque IDs and categories only.
      const names = new Set(points.map(({ name }) => name));
      for (const name of [
        "reducer_latency_ms",
        "scene_apply_ms",
        ...(!external || shellInput.scene.atlases ? ["asset_cache"] : []),
        "inspector_traversal",
        "accessibility_mode",
        "scene_recovery",
      ])
        expect(names.has(name), name).toBe(true);
      expect(
        new Set(
          points
            .filter(({ name }) => name === "accessibility_mode")
            .map(({ category }) => category),
        ),
      ).toEqual(new Set(["canvas", "text", "reduced_motion"]));
      for (const point of points) {
        expect(
          Object.keys(point).every((key) => MEASUREMENT_FIELDS.includes(key)),
          JSON.stringify(point),
        ).toBe(true);
        if (point.worldId !== undefined) expect(point.worldId).toBe(scope.worldId);
      }
      const serialized = JSON.stringify(points);
      for (const hidden of ["principal-runtime", "hall-inspect", actorId, "Keeper", "scripted:"])
        expect(serialized.includes(hidden), hidden).toBe(false);
      console.info(
        "Renderer tier correctness",
        JSON.stringify(
          tierComparisons.map(({ state, tier, backend, adapter, textureBytes }) => ({
            state,
            tier,
            backend,
            adapter,
            textureBytes,
          })),
        ),
      );
      const report = {
        ...(external
          ? {
              pack: world.artifact.packId,
              dayLengthMs: dayLength.toString(),
              actor: actorId,
              object: objectId,
              browserShell,
              browserAssets,
            }
          : {}),
        viewports: CAPTURE_VIEWPORTS,
        captures,
        rendererBackends: [backend],
        tierComparisons,
        measurements: [...names].sort(),
        webVitals: vitals,
      };
      await writeFile(path.join(out, "captures.json"), `${JSON.stringify(report, null, 2)}\n`);
      if (
        backend === "webgl2" &&
        (process.env.CLOCKGROVE_WAVE4_EVIDENCE !== undefined || external)
      ) {
        const primary = JSON.parse(
          await readFile(path.join(evidenceRoot, "captures.json"), "utf8"),
        );
        primary.rendererBackends.push(backend);
        primary.tierComparisons.push(...tierComparisons);
        primary.backendCaptures = captures.map((capture) => ({
          ...capture,
          backend,
          file: `webgl2/${capture.file}`,
        }));
        await writeFile(
          path.join(evidenceRoot, "captures.json"),
          `${JSON.stringify(primary, null, 2)}\n`,
        );
      }
    } catch (error) {
      throw stopped ? new Error("Capture run stopped", { cause: error }) : error;
    } finally {
      clearInterval(watch);
      await browser?.close();
      await server.close();
    }
  });
};
it.each(BACKENDS)(
  "captures the Wave 4 golden states at each visual matrix viewport (%s)",
  captureGoldenStates,
  240_000,
);

// One Vite server and browser, shared by the renderer proofs below on both backends: each page
// picks its backend before the renderer loads. Every proof uses the renderer fixture's shell.
let rendererProof;
afterAll(async () => {
  const started = await rendererProof?.catch(() => undefined);
  await started?.browser.close();
  await started?.server.close();
});

async function withRendererProof(shell, run) {
  rendererProof ??= startRendererProof(shell);
  const { browser, origin } = await rendererProof;
  await run(browser, origin);
}

async function startRendererProof(shell) {
  let server, browser;
  try {
    server = await createServer({
      root: path.join(root, "apps/web"),
      configFile: path.join(root, "apps/web/vite.config.ts"),
      define: { __WORLD_SHELL__: JSON.stringify(shell) },
      server: { host: "127.0.0.1", port: 0 },
      plugins: [
        {
          name: "renderer-proof-backend",
          transform(code, id) {
            if (id.split("?")[0] === path.join(root, "apps/web/src/renderer.ts"))
              return {
                code: code.replace(
                  "new THREE.WebGPURenderer({",
                  'new THREE.WebGPURenderer({ forceWebGL: globalThis.proofBackend === "webgl2",',
                ),
                map: null,
              };
          },
        },
      ],
    });
    await server.listen();
    browser = await chromium.launch({ headless: true, args: GPU_FLAGS });
    return { server, browser, origin: `http://127.0.0.1:${server.httpServer.address().port}` };
  } catch (error) {
    await browser?.close();
    await server?.close();
    throw error;
  }
}

async function prepareRendererProof(page, origin, shell, name, body, backend) {
  await page.addInitScript(
    ([shell, backend]) => {
      globalThis.__WORLD_SHELL__ = shell;
      globalThis.proofBackend = backend;
      globalThis.proofFrame = () =>
        new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      globalThis.proofLoad = (module) => new Function(`return import("/src/${module}.ts")`)();
      globalThis.proofAdapter = async (wire, content) => {
        const { ThreeWorldSceneAdapter } = await proofLoad("renderer");
        let adapter;
        await new Promise((resolve, reject) => {
          adapter = new ThreeWorldSceneAdapter(
            document.querySelector("#scene"),
            resolve,
            (reason) => reject(new Error(reason)),
            () => {},
            content,
          );
        });
        adapter.setReducedMotion(true);
        adapter.loadSnapshot({
          ...wire,
          revision: BigInt(wire.revision),
          simulationTime: BigInt(wire.simulationTime),
        });
        return adapter;
      };
    },
    [shell, backend],
  );
  await page.route(`**/${name}`, (route) => route.fulfill({ contentType: "text/html", body }));
  await page.goto(`${origin}/${name}`);
}

async function rendererFixture() {
  return Promise.all(
    ["shell.json", "snapshot.json"].map(async (name) =>
      JSON.parse(await readFile(path.join(root, "worlds/fixture/renderer", name), "utf8")),
    ),
  );
}

it("viewport DPR sizing stays bounded across tiers, resizes and phone profiles on both backends", async () => {
  if (isNativeWorldOwnerChild()) return;
  const [shell, wire] = await rendererFixture();
  for (const backend of ["webgpu", "webgl2"]) {
    await withRendererProof(shell, async (browser, origin) => {
      for (const profile of [{ width: 390, height: 844, dpr: 3 }]) {
        const page = await browser.newPage({
          viewport: profile,
          deviceScaleFactor: profile.dpr,
          reducedMotion: "reduce",
        });
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await prepareRendererProof(
          page,
          origin,
          shell,
          "viewport-proof",
          '<style>body{margin:0}#scene{width:100vw;height:100vh}</style><div id="scene"></div>',
          backend,
        );
        await page.evaluate(async (wire) => {
          const adapter = await proofAdapter(wire);
          globalThis.viewportProof = adapter;
        }, wire);
        for (const tier of TIERS) {
          const result = await page.evaluate(async (tier) => {
            const a = globalThis.viewportProof;
            a.setQuality(tier);
            await proofFrame();
            const canvas = a.canvas;
            return {
              backend: a.backend,
              tier: a.tier,
              output: [canvas.width, canvas.height],
              css: [canvas.clientWidth, canvas.clientHeight],
              scene: [a.scenePass.renderTarget.width, a.scenePass.renderTarget.height],
              bytes: a.metrics.textureBytes,
              camera: [a.camera.left, a.camera.right, a.camera.top, a.camera.bottom],
            };
          }, tier);
          const caps = { low: 512000, medium: 1000000, high: 3000000 };
          const scale = Math.min(
            profile.dpr,
            Math.sqrt(caps[tier] / (profile.width * profile.height)),
          );
          const expected = [Math.floor(profile.width * scale), Math.floor(profile.height * scale)];
          expect(result).toMatchObject({
            backend,
            tier,
            output: expected,
            css: [profile.width, profile.height],
            camera: [
              -Math.max(320, (200 * profile.width) / profile.height),
              Math.max(320, (200 * profile.width) / profile.height),
              Math.max(200, (320 * profile.height) / profile.width),
              -Math.max(200, (320 * profile.height) / profile.width),
            ],
          });
          expect(result.scene).toEqual(
            expected.map((value) => Math.floor(value * (tier === "low" ? 0.5 : 1))),
          );
          expect(result.bytes).toBeLessThanOrEqual(
            { low: 16, medium: 64, high: 192 }[tier] * 1024 * 1024,
          );
          expect(result.bytes).toBeGreaterThan(0);
        }
        await page.setViewportSize({ width: 800, height: 400 });
        await expect
          .poll(() =>
            page.evaluate(() => [
              viewportProof.camera.left,
              viewportProof.camera.right,
              viewportProof.camera.top,
              viewportProof.camera.bottom,
            ]),
          )
          .toEqual([-400, 400, 200, -200]);
        await page.setViewportSize({ width: 320, height: 200 });
        await expect
          .poll(() =>
            page.evaluate(() => [viewportProof.canvas.width, viewportProof.canvas.height]),
          )
          .toEqual([320 * profile.dpr, 200 * profile.dpr]);
        await page.evaluate(() => viewportProof.destroy());
        expect(errors).toEqual([]);
        await page.close();
      }
    });
  }
}, 120_000);

it("continuous projected time of day lights and grades both renderer backends", async () => {
  if (isNativeWorldOwnerChild()) return;
  const { defaultSceneLighting, decodeSceneProjection } = await import(
    "../../packages/contracts/src/index.ts"
  );
  const [shell, originalWire] = await rendererFixture();
  const wire = {
    ...originalWire,
    effects: [
      {
        role: "lantern",
        assetId: "fixture-lamp",
        animationFamily: "static",
        pose: originalWire.entities[0].pose,
      },
    ],
  };
  const times = [0, 21600000, 43200000, 64800000, 21599000, 21601000, 64799000, 64801000, 86400000];
  const projections = times.map((time) => ({
    ...wire,
    simulationTime: String(time),
    lighting: defaultSceneLighting(BigInt(time), { rainIntensity: 0 }, wire.effects ?? []),
  }));
  projections.forEach((projection) => decodeSceneProjection(projection));
  for (const backend of ["webgpu", "webgl2"]) {
    await withRendererProof(shell, async (browser, origin) => {
      const page = await browser.newPage({
        viewport: { width: 800, height: 600 },
        reducedMotion: "reduce",
      });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await prepareRendererProof(
        page,
        origin,
        shell,
        "continuous-proof",
        '<div id="scene" style="width:640px;height:400px"></div>',
        backend,
      );
      const result = await page.evaluate(
        async ({ projections, wire }) => {
          const { effectsText } = await proofLoad("world-scene-adapter");
          const adapter = await proofAdapter(projections[0]);
          const render = () => {
            adapter.composer.render();
            return adapter.renderer.domElement.toDataURL();
          };
          const rows = [];
          for (const projection of projections) {
            adapter.loadSnapshot({
              ...projection,
              revision: BigInt(projection.revision),
              simulationTime: BigInt(projection.simulationTime),
            });
            await proofFrame();
            const image = render();
            rows.push({
              image,
              ambient: adapter.ambient.intensity,
              colour: adapter.ambient.color.getHexString(),
              background: adapter.scene.background.getHexString(),
              fog: adapter.scene.fog.color.getHexString(),
              grade: adapter.environmentGrade.value.getHexString(),
              sun: adapter.sky[0].intensity,
              moon: adapter.sky[1].intensity,
              key: adapter.scene.userData.gradingKey,
              lamps: adapter.lights.map((light) => light.intensity),
              text: effectsText(adapter.projection).lights,
            });
          }
          const original = render();
          const graded = {
            ...projections[8],
            lighting: {
              ...projections[8].lighting,
              environment: { ...projections[8].lighting.environment, gradeColour: "#ff0000" },
            },
          };
          adapter.loadSnapshot({
            ...graded,
            revision: BigInt(graded.revision),
            simulationTime: BigInt(graded.simulationTime),
          });
          const gradeChangesPixels = original !== render();
          adapter.loadSnapshot({
            ...projections[8],
            revision: BigInt(projections[8].revision),
            simulationTime: BigInt(projections[8].simulationTime),
          });
          adapter.setQuality("high");
          const highGrade = adapter.environmentGrade.value.getHexString();
          adapter.loadSnapshot({
            ...wire,
            revision: BigInt(wire.revision),
            simulationTime: 43200000n,
          });
          const legacy = [
            adapter.ambient.intensity,
            adapter.ambient.color.getHexString(),
            adapter.environmentGrade.value.getHexString(),
          ];
          const api = adapter.backend;
          adapter.destroy();
          return { rows, highGrade, legacy, api, gradeChangesPixels };
        },
        { projections, wire },
      );
      expect(result.api).toBe(backend);
      expect(result.rows.slice(0, 4).map(({ key }) => key)).toEqual([
        "night",
        "dawn",
        "day",
        "dusk",
      ]);
      expect(result.rows[0]).toMatchObject({
        ambient: Math.PI * 0.4,
        colour: "9caeca",
        background: "192b20",
        fog: "25334c",
        grade: "d6dfff",
        sun: 0,
        moon: Math.PI * 0.25,
      });
      expect(result.rows[2]).toMatchObject({
        ambient: Math.PI,
        colour: "ffffff",
        background: "3f6b3a",
        fog: "43534b",
        grade: "ffffff",
        sun: Math.PI,
        moon: 0,
      });
      expect(result.rows[0].lamps).toEqual([1500]);
      expect(result.rows[2].lamps).toEqual([]);
      expect(result.rows.slice(0, 4).map(({ text }) => text)).toEqual([
        "lantern lit",
        "lantern lit",
        "off",
        "lantern lit",
      ]);
      for (const index of [1, 3]) {
        expect(result.rows[index].lamps[0]).toBeCloseTo(750, 8);
        expect(result.rows[index].sun).toBeCloseTo(Math.PI / 2, 10);
        expect(result.rows[index].grade).toBe("ffd6b0");
      }
      for (const [before, after] of [
        [4, 5],
        [6, 7],
      ]) {
        expect(Math.abs(result.rows[before].sun - result.rows[after].sun)).toBeLessThan(0.002);
        expect(Math.abs(result.rows[before].ambient - result.rows[after].ambient)).toBeLessThan(
          0.002,
        );
      }
      expect(new Set(result.rows.slice(0, 3).map(({ image }) => image)).size).toBe(3);
      expect(result.rows[8].image).toBe(result.rows[0].image);
      expect(result.gradeChangesPixels).toBe(true);
      expect(result.highGrade).toBe("d6dfff");
      expect(result.legacy).toEqual([Math.PI, "ffffff", "ffffff"]);
      expect(errors).toEqual([]);
      await page.close();
    });
  }
}, 120_000);
