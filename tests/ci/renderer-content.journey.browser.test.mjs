// The product renderer under software rendering (SwiftShader), the only GPU this CI host has, on both
// backends. These are correctness checks, never hardware timing claims.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer } from "../../apps/web/node_modules/vite/dist/node/index.js";
import { defaultSceneLighting } from "../../apps/web/src/scene-look.ts";
import { neutralShell } from "../../apps/web/src/shell-input.ts";
import { effectsText } from "../../apps/web/src/world-scene-adapter.ts";
import { decodeSceneProjection } from "../../packages/contracts/src/index.ts";

const root = path.resolve(".");
let world;
let server;
let browser;
let port;
let forceWebGL = false;

// One fixture world, Vite server and browser serve both backends; each backend's pages open in fresh
// contexts after the module graph is invalidated, so the renderer is transformed for that backend.
beforeAll(async () => {
  const [{ encodeToKTX2 }, { MeshoptEncoder }] = await Promise.all([
    import("../../packages/assets/node_modules/ktx2-encoder/dist/node/index.js"),
    import("../../packages/assets/node_modules/meshoptimizer/meshopt_encoder.js"),
  ]);
  const ktx = await encodeToKTX2(new Uint8Array(), {
    imageDecoder: async () => ({
      width: 4,
      height: 4,
      data: new Uint8Array(Array.from({ length: 16 }, () => [255, 0, 0, 255]).flat()),
    }),
    generateMipmap: false,
  });
  await MeshoptEncoder.ready;
  const vertices = new Float32Array([-1, 0, 0, 1, 0, 0, 0, 1, 0]);
  const encoded = MeshoptEncoder.encodeGltfBuffer(
    new Uint8Array(vertices.buffer),
    3,
    12,
    "ATTRIBUTES",
  );
  const gltf = {
    asset: { version: "2.0" },
    extensionsUsed: ["EXT_meshopt_compression"],
    extensionsRequired: ["EXT_meshopt_compression"],
    buffers: [
      {
        byteLength: encoded.length,
        uri: `data:application/octet-stream;base64,${Buffer.from(encoded).toString("base64")}`,
      },
    ],
    bufferViews: [
      {
        buffer: 0,
        byteLength: 36,
        byteStride: 12,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 0,
            byteOffset: 0,
            byteLength: encoded.length,
            byteStride: 12,
            count: 3,
            mode: "ATTRIBUTES",
            filter: "NONE",
          },
        },
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: "VEC3",
        min: [-1, 0, 0],
        max: [1, 1, 0],
      },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  };
  // Compose from an external world directory; every library import still resolves at the pinned checkout.
  world = await mkdtemp(path.join(os.tmpdir(), "clockgrove-renderer-world-"));
  const pinned = `${path.relative(world, root).split(path.sep).join("/")}/`;
  await Promise.all(
    ["index.html", "main.ts", "content.ts", "snapshot.json"].map(async (file) => {
      const source = await readFile(path.join(root, "worlds/fixture/renderer", file), "utf8");
      await writeFile(path.join(world, file), source.replaceAll("../../../", pinned));
    }),
  );
  // The same page filling the viewport, for the output-sizing proof on a phone profile.
  await writeFile(
    path.join(world, "viewport.html"),
    (await readFile(path.join(world, "index.html"), "utf8")).replace(
      "#scene { width: 640px; height: 400px; max-width: 100%; }",
      "body { overflow: hidden; } #scene { position: fixed; inset: 0; }",
    ),
  );
  server = await createServer({
    root: world,
    define: { __WORLD_SHELL__: JSON.stringify(neutralShell) },
    configFile: path.join(root, "apps/web/vite.config.ts"),
    server: { host: "127.0.0.1", port: 0, fs: { allow: [root, world] } },
    plugins: [
      {
        name: "force-product-backend",
        configureServer(vite) {
          vite.middlewares.use(async (request, response, next) => {
            if (request.url === "/generated.ktx2") {
              response.end(ktx);
              return;
            }
            if (request.url === "/generated.gltf") {
              response.setHeader("content-type", "application/json");
              response.end(JSON.stringify(gltf));
              return;
            }
            if (request.url?.startsWith("/decoders/")) {
              const name = path.basename(request.url);
              if (!["basis_transcoder.js", "basis_transcoder.wasm"].includes(name)) {
                next();
                return;
              }
              response.end(
                await readFile(
                  path.join(root, "apps/web/node_modules/three/examples/jsm/libs/basis", name),
                ),
              );
              return;
            }
            next();
          });
        },
        transform(code, id) {
          if (forceWebGL && id.split("?")[0] === path.join(root, "apps/web/src/renderer.ts"))
            return {
              code: code.replace(
                "new THREE.WebGPURenderer({",
                "new THREE.WebGPURenderer({ forceWebGL: true,",
              ),
              map: null,
            };
        },
      },
    ],
  });
  await server.listen();
  port = server.httpServer.address().port;
  browser = await chromium.launch({
    headless: true,
    args: [
      "--enable-unsafe-webgpu",
      "--enable-unsafe-swiftshader",
      "--use-webgpu-adapter=swiftshader",
      "--use-angle=swiftshader",
      "--enable-features=Vulkan",
      "--use-vulkan=swiftshader",
    ],
  });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await server?.close();
  if (world) await rm(world, { recursive: true, force: true });
});

// Product content uses the actual adapter, with no world runtime, database or authentication.
// 120 s per backend bounds software shader compilation at three tiers inside the existing browser job.
it.each(["webgpu", "webgl2"])(
  "world content shares the product look, content lights and shadows, and contains failures (%s)",
  async (backend) => {
    forceWebGL = backend === "webgl2";
    server.environments.client.moduleGraph.invalidateAll();
    const open = async (
      query = "",
      viewport = { width: 800, height: 600 },
      deviceScaleFactor = 1,
    ) => {
      const page = await browser.newPage({ viewport, deviceScaleFactor });

      await page.goto(`http://127.0.0.1:${port}/${query}`);
      await page.waitForFunction(
        () => globalThis.fixtureRenderer?.adapter.metrics.firstRenderMs !== undefined,
      );
      return page;
    };
    const lit = await open("?lighting");
    await lit.waitForFunction(
      () => globalThis.fixtureRenderer.adapter.metrics.contentStatus === "ready",
    );
    const lighting = await lit.evaluate(async () => {
      const f = globalThis.fixtureRenderer;
      const adapter = f.adapter;
      f.setReducedMotion(true);
      f.setEnvironment(32_400_000, 0);
      const capture = async () => {
        await new Promise(requestAnimationFrame);
        return f.capture();
      };
      const counts = [];
      const grounding = [];
      const lamps = [];
      for (const tier of ["low", "medium", "high"]) {
        f.setQuality(tier);
        adapter.updateContent(0);
        await capture();
        counts.push([
          adapter.metrics.contentLights,
          adapter.metrics.shadowMaps,
          adapter.metrics.shadowTextureBytes,
          adapter.metrics.textureBytes,
        ]);
        const body = adapter.drawn.get("object-fixture");
        grounding.push({
          contacts: adapter.metrics.contactShadows,
          flags: [body.body.castShadow, body.body.receiveShadow],
          shadowSides: [].concat(body.body.material).map((material) => material.shadowSide),
        });
        // High holds the lamp map only under the quality lab's trial until the lab measures it.
        const budgetMaps = adapter.metrics.lampShadowMaps;
        if (tier === "high") adapter.setLampShadowTrial(true);
        await capture();
        lamps.push({
          budgetMaps,
          maps: adapter.metrics.lampShadowMaps,
          bytes: adapter.metrics.shadowTextureBytes,
          standIns: adapter.metrics.lampStandIns,
        });
        if (tier === "high") adapter.setLampShadowTrial(false);
      }
      const oldMaps = adapter.sky.map((light) => light.shadow.map);
      let retired = 0;
      for (const map of oldMaps) map?.addEventListener("dispose", () => retired++);
      adapter.setCamera({ x: 80, y: 80, zoom: 2 });
      const direction = adapter.sky[0].position
        .clone()
        .sub(adapter.sky[0].target.position)
        .normalize();
      f.setQuality("low");
      await capture();
      const lowDirection = adapter.sky[0].position
        .clone()
        .sub(adapter.sky[0].target.position)
        .normalize();
      const directionError = direction.distanceTo(lowDirection);
      const low = [
        adapter.metrics.contentLights,
        adapter.metrics.shadowMaps,
        adapter.metrics.shadowTextureBytes,
        adapter.sky.every((light) => !light.castShadow),
      ];
      const status = adapter.metrics.contentStatus;
      f.setQuality("high");
      f.setContentLights(true);
      adapter.setLampShadowTrial(true);
      await capture();
      const lampRef = adapter.keyLamp;
      const lampBefore = [adapter.metrics.lampShadowMaps, lampRef?.castShadow];
      let failureRetired = 0;
      for (const light of adapter.sky)
        light.shadow.map?.addEventListener("dispose", () => failureRetired++);
      f.diagnostics.lightSources[0].position = new Array(3);
      adapter.updateContent(0);
      await capture();
      const failure = [
        adapter.metrics.contentStatus,
        adapter.metrics.contentFailure,
        adapter.metrics.contentLights,
        adapter.metrics.shadowMaps,
        adapter.metrics.shadowTextureBytes,
        f.diagnostics.root.parent === null,
        document.querySelector("#status").textContent,
      ];
      const lampFailure = [
        ...lampBefore,
        adapter.metrics.lampShadowMaps,
        adapter.metrics.lampStandIns,
        lampRef.castShadow,
        lampRef.shadow.map,
        adapter.keyLamp === undefined,
      ];
      // #266: the unkeyed marker's bottom meets its anchor, and a placed lamp's light stays 35
      // units in front of the lamp's real depth (floor depth -√3·y at 12 units below the light).
      const marker = adapter.drawn.get("object-fixture");
      marker.body.geometry.computeBoundingBox();
      const projection = adapter.projection;
      const [entity] = projection.entities;
      adapter.drawEnvironment({
        ...projection,
        lighting: {
          ...projection.lighting,
          placed: [
            {
              pose: { ...entity.pose, coordinates: ["400", "800", "0"] },
              colour: "#ffb966",
              intensity: 1500,
              rangeMetres: 14.4,
            },
          ],
        },
      });
      const [lamp] = adapter.lights;
      const projected = {
        key: marker.key ?? null,
        markerBottom: marker.body.geometry.boundingBox.min.y,
        markerDepth: marker.body.position.z + Math.sqrt(3) * marker.body.position.y,
        lampOffset: Math.abs(lamp.position.y - 12) > 10,
        lampDepth: lamp.position.z - 35 + Math.sqrt(3) * (lamp.position.y - 12),
      };
      f.destroy();
      return {
        status,
        counts,
        grounding,
        lamps,
        lampFailure,
        retired,
        low,
        directionError,
        failureRetired,
        failure,
        disposed: adapter.contentLights.length === 0,
        projected,
      };
    });
    expect(lighting.projected.key).toBeNull();
    expect(lighting.projected.markerBottom).toBeCloseTo(0, 4);
    expect(lighting.projected.markerDepth).toBeCloseTo(0, 3);
    expect(lighting.projected.lampOffset).toBe(true);
    expect(lighting.projected.lampDepth).toBeCloseTo(0, 3);
    expect(lighting.counts.map((row) => row.slice(0, 3))).toEqual([
      [2, 0, 0],
      [4, 1, 3_145_728],
      [8, 2, 25_165_824],
    ]);
    for (let i = 0; i < 3; i++)
      expect(lighting.counts[i][3]).toBeLessThanOrEqual([16, 64, 192][i] * 1024 * 1024);
    expect(lighting.grounding.map((row) => row.contacts)).toEqual([3, 3, 3]);
    expect(lighting.grounding.map((row) => row.flags)).toEqual([
      [false, false],
      [true, true],
      [true, true],
    ]);
    for (const row of lighting.grounding)
      expect(row.shadowSides.every((side) => side === 2)).toBe(true);
    // #266 lamp shadows: the key lamp casts at high only, one 256-px cube map (4,718,592 B) beside
    // the sky's; below it, each contact carries a stand-in. The budget holds no lamp map until the
    // quality lab measures it; its trial holds one at high.
    expect(lighting.lamps.map((row) => row.budgetMaps)).toEqual([0, 0, 0]);
    expect(lighting.lamps.map((row) => row.maps)).toEqual([0, 0, 1]);
    expect(lighting.lamps[2].bytes).toBe(29_884_416);
    // Every contact shape within the lamps' 30 m, the marker's and both content contacts, takes
    // the stand-in where no lamp map is held, and none does under the map.
    expect(lighting.lamps.map((row) => row.standIns)).toEqual([3, 3, 0]);
    expect(lighting.lampFailure).toEqual([1, true, 0, 0, false, null, true]);
    expect(lighting.status).toBe("ready");
    expect(lighting.retired).toBeGreaterThanOrEqual(2);
    expect(lighting.low).toEqual([2, 0, 0, true]);
    expect(lighting.directionError).toBeLessThan(1e-12);
    expect(lighting.failure).toEqual(["failed", "content_contract", 0, 0, 0, true, "Scene ready"]);
    expect(lighting.failureRetired).toBeGreaterThanOrEqual(2);
    expect(lighting.disposed).toBe(true);
    await lit.close();
    const page = await open();
    await page.waitForFunction(
      () => globalThis.fixtureRenderer.adapter.metrics.contentStatus !== "loading",
    );

    const capture = async () => page.evaluate(() => globalThis.fixtureRenderer.capture());
    const initial = await page.evaluate(() => {
      const f = globalThis.fixtureRenderer;
      return {
        backend: f.adapter.backend,
        ready: f.diagnostics.ready,
        frame: f.diagnostics.lastFrame,
        skinned: f.diagnostics.model.isSkinnedMesh,
        normal: !!f.diagnostics.sprite.material.normalMap,
        depth: !!f.diagnostics.sprite.material.depthNode,
        reports: f.reports,
      };
    });
    expect(initial.backend).toBe(backend);
    const software = await page.evaluate(() => {
      const adapter = globalThis.fixtureRenderer.adapter;
      if (adapter.backend === "webgpu")
        return adapter.renderer.backend.device.adapterInfo.architecture;
      const gl = adapter.renderer.getContext();
      return gl.getParameter(gl.getExtension("WEBGL_debug_renderer_info").UNMASKED_RENDERER_WEBGL);
    });
    expect(software).toMatch(/swiftshader/i);
    await page.evaluate(() => {
      const f = globalThis.fixtureRenderer;
      f.intents = [];
      f.adapter.onIntent((intent) => f.intents.push(intent));
    });
    await page.locator("canvas").click({ position: { x: 270, y: 180 } });
    expect(await page.evaluate(() => globalThis.fixtureRenderer.intents)).toEqual([]);
    await page.locator("canvas").click({ position: { x: 320, y: 200 } });
    expect(await page.evaluate(() => globalThis.fixtureRenderer.intents)).toEqual([
      { type: "select", objectId: "object-fixture" },
    ]);
    expect([initial.ready, initial.skinned, initial.normal, initial.depth]).toEqual([
      true,
      true,
      true,
      true,
    ]);
    const angle = () => page.evaluate(() => globalThis.fixtureRenderer.diagnostics.boneAngle);
    const moving = await angle();
    await expect.poll(angle).not.toBe(moving);
    await page.evaluate(() => globalThis.fixtureRenderer.setReducedMotion(true));
    await expect.poll(angle).toBe(0);
    const held = await capture();
    // Decision: 80 ms spans multiple frames at the existing 30 fps floor for the held-picture check.
    await page.waitForTimeout(80);
    expect(await capture()).toBe(held);
    const sliderErrors = [];
    page.on("pageerror", (error) => sliderErrors.push(error.message));
    const slider = page.getByRole("slider", { name: "Time of day" });
    await slider.click({ position: { x: 39, y: 8 } });
    const inputTime = Number(await slider.inputValue());
    expect(Number.isInteger(inputTime)).toBe(false);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const f = globalThis.fixtureRenderer;
          return [
            String(f.snapshot.simulationTime),
            String(f.diagnostics.lastFrame.simulationTime),
          ];
        }),
      )
      .toEqual([String(Math.round(inputTime)), String(Math.round(inputTime))]);
    expect(await capture()).not.toBe(held);
    expect(sliderErrors).toEqual([]);
    await page.evaluate(() => globalThis.fixtureRenderer.setEnvironment(79_200_000, 9000));
    await expect
      .poll(() =>
        page.evaluate(() => {
          const frame = globalThis.fixtureRenderer.diagnostics.lastFrame;
          return [
            String(frame.simulationTime),
            frame.weather.rainIntensity,
            frame.reducedMotion,
            frame.timeMs,
          ];
        }),
      )
      .toEqual(["79200000", 9000, true, 0]);
    expect(await capture()).not.toBe(held);
    for (const quality of ["medium", "high", "low"]) {
      await page.evaluate((q) => globalThis.fixtureRenderer.setQuality(q), quality);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const f = globalThis.fixtureRenderer;
            return [f.diagnostics.lastFrame.qualityTier, f.diagnostics.sprite.material.type];
          }),
        )
        .toEqual([
          quality,
          quality === "low" ? "MeshLambertNodeMaterial" : "MeshStandardNodeMaterial",
        ]);
    }
    await page.evaluate(() => globalThis.fixtureRenderer.setEnvironment(43_200_000, 0));
    const mapped = await capture();
    await page.evaluate(() => globalThis.fixtureRenderer.setNormalEnabled(false));
    expect(await capture()).not.toBe(mapped);
    const sample = async (y = 194) =>
      page.evaluate(async (sampleY) => {
        const image = new Image();
        image.src = globalThis.fixtureRenderer.capture();
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = 640;
        canvas.height = 400;
        const context = canvas.getContext("2d");
        context.drawImage(image, 0, 0);
        return [...context.getImageData(320, sampleY, 1, 1).data];
      }, y);
    await page.evaluate(() => {
      const f = globalThis.fixtureRenderer;
      f.setDepthEnabled(false);
      f.setContentAnchor(-0.2, 0.2);
    });
    const behind = await sample();
    await page.evaluate(() => globalThis.fixtureRenderer.setContentAnchor(0.2, -0.2));
    const front = await sample();
    expect(front).not.toEqual(behind);
    await page.evaluate(() => globalThis.fixtureRenderer.setContentAnchor(-0.2, 0.2));
    await page.evaluate(() => globalThis.fixtureRenderer.setDepthEnabled(true));
    expect(await sample()).not.toEqual(behind);
    await page.evaluate(() => {
      const f = globalThis.fixtureRenderer;
      f.setDepthEnabled(false);
      f.setContentAnchor(0, 0);
      f.setModelAnchor(-0.8, 0.8);
      // #266: the marker now stands on its anchor and reaches y = 184; this pair compares content
      // with content, so the marker steps aside for it.
      f.adapter.drawn.get("object-fixture").body.visible = false;
    });
    const spriteFront = await sample(184);
    await page.evaluate(() => globalThis.fixtureRenderer.setModelAnchor(0.2, -0.2));
    const modelFront = await sample(184);
    // #266: content sits in real depth: its anchor is unscaled in depth, and a nearer anchor is
    // nearer the camera by the floor's slope (6.25√3 scene units per metre of x - y).
    const depth = await page.evaluate(() => {
      const f = globalThis.fixtureRenderer;
      const anchor = f.diagnostics.model.parent;
      const front = anchor.position.z;
      f.setModelAnchor(-0.8, 0.8);
      const back = anchor.position.z;
      f.setModelAnchor(0.2, -0.2);
      return { scale: anchor.scale.toArray(), front, back };
    });
    await page.evaluate(() => {
      globalThis.fixtureRenderer.adapter.drawn.get("object-fixture").body.visible = true;
    });
    expect(depth.scale).toEqual([12.5, 12.5, 12.5]);
    expect(depth.front - depth.back).toBeCloseTo(2 * 6.25 * Math.sqrt(3), 5);
    expect(spriteFront[2]).toBeGreaterThan(spriteFront[0]);
    expect(modelFront[0]).toBeGreaterThan(modelFront[2]);
    expect(
      await page.evaluate(() => globalThis.fixtureRenderer.adapter.metrics.textureBytes),
    ).toBeLessThanOrEqual(16 * 1024 * 1024);
    await page.evaluate(() => globalThis.fixtureRenderer.setModelAnchor(-2, -2));
    const compression = await page.evaluate(async () => {
      const f = globalThis.fixtureRenderer;
      const { ktx2, gltf } = await f.diagnostics.loaders({
        basis: "/decoders/",
        draco: "/decoders/",
      });
      const texture = await ktx2.loadAsync("/generated.ktx2");
      const loaded = await gltf.loadAsync("/generated.gltf");
      const positions = [...loaded.scene.children[0].geometry.getAttribute("position").array];
      f.diagnostics.sprite.material.map = texture;
      f.diagnostics.sprite.material.needsUpdate = true;
      f.capture();
      return {
        compressed: texture.isCompressedTexture,
        size: [texture.image.width, texture.image.height],
        positions,
      };
    });
    expect(compression).toEqual({
      compressed: true,
      size: [4, 4],
      positions: [-1, 0, 0, 1, 0, 0, 0, 1, 0],
    });
    const compressedPixel = await sample(184);
    expect(compressedPixel[0]).toBeGreaterThan(compressedPixel[1]);
    expect(compressedPixel[0]).toBeGreaterThan(compressedPixel[2]);
    // Scene budgets (plan §9.3) on this backend. The frame ring holds the latest 120 intervals; the
    // page first draws 120 frames past the readbacks above, which block its main thread.
    const { budgets } = JSON.parse(
      await readFile(path.join(root, "apps/web/scene-budgets.json"), "utf8"),
    );
    const runtime = await page.evaluate(async () => {
      const f = globalThis.fixtureRenderer;
      const metrics = f.adapter.metrics;
      for (let frame = 0; frame < 120; frame++) await new Promise(requestAnimationFrame);
      const frames = [...metrics.frameMs].sort((a, b) => a - b);
      // Each move is a patch on the drawn scope, so its draw is what patchMs measures; a rebuild
      // would release the drawn body and leave patchMs at 0.
      const body = f.adapter.drawn.get("object-fixture").body;
      const patchDraws = [];
      for (let move = 0; move < 9; move++) {
        metrics.patchMs = 0;
        f.moveMarker(0.5 + move / 10, 0.5);
        patchDraws.push(metrics.patchMs);
      }
      return {
        drawn: [frames.length, f.snapshot.entities.length, f.adapter.drawn.size],
        patched: f.adapter.drawn.get("object-fixture").body === body,
        patchDraws,
        measured: {
          firstSceneRenderMs: metrics.firstRenderMs,
          frameTimeMs: frames[Math.floor(frames.length * 0.95)],
          textureBytes: metrics.textureBytes,
          entityCount: metrics.entityCount,
          patchApplicationMs: [...patchDraws].sort((a, b) => a - b)[4],
        },
      };
    });
    const { measured, patchDraws } = runtime;
    // The snapshot's whole map is drawn and counted, and the moves kept the drawn body. This page
    // loads no atlas (neutral shell), so atlasTextureBytes is not measured here.
    expect([...runtime.drawn, runtime.patched]).toEqual([
      120,
      measured.entityCount,
      measured.entityCount,
      true,
    ]);
    for (const [name, value] of Object.entries(measured))
      expect(
        [name, value <= budgets[name].limit],
        name === "patchApplicationMs"
          ? `patchApplicationMs median of ${JSON.stringify(patchDraws)}`
          : `${name} ${value}`,
      ).toEqual([name, true]);
    // Continuous projected time of day: the lighting the client derives sets the lights and grade,
    // which wrap at midnight and change the drawn picture (moved from golden-states, issue 619). The
    // fixture page's `-lantern` pack places a lantern at the marker.
    const committed = JSON.parse(
      await readFile(path.join(root, "worlds/fixture/renderer/snapshot.json"), "utf8"),
    );
    const pose = committed.entities[0].pose;
    const lantern = { role: "lantern", assetId: "fixture-lamp", animationFamily: "static", pose };
    const wire = { ...committed, pack: { id: "fixture-renderer-lantern", version: "1.0.0" } };
    const times = [
      0, 21600000, 43200000, 64800000, 21599000, 21601000, 64799000, 64801000, 86400000,
    ];
    const projections = times.map((time) => ({ ...wire, simulationTime: String(time) }));
    for (const projection of projections) decodeSceneProjection(projection);
    expect(
      times.slice(0, 4).map((time) => {
        const simulationTime = BigInt(time);
        const lighting = defaultSceneLighting(simulationTime, { rainIntensity: 0 }, [lantern]);
        return effectsText({ ...committed, simulationTime, effects: [lantern], lighting }).lights;
      }),
    ).toEqual(["lantern lit", "lantern lit", "off", "lantern lit"]);
    const day = await page.evaluate(
      async ({ projections, wire }) => {
        const f = globalThis.fixtureRenderer;
        const adapter = f.adapter;
        const load = (projection) =>
          adapter.loadSnapshot({
            ...projection,
            revision: BigInt(projection.revision),
            simulationTime: BigInt(projection.simulationTime),
          });
        const rows = [];
        for (const projection of projections) {
          load(projection);
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
          rows.push({
            image: f.capture(),
            ambient: adapter.ambient.intensity,
            colour: adapter.ambient.color.getHexString(),
            background: adapter.scene.background.getHexString(),
            fog: adapter.scene.fog.color.getHexString(),
            grade: adapter.environmentGrade.value.getHexString(),
            sun: adapter.sky[0].intensity,
            moon: adapter.sky[1].intensity,
            key: adapter.scene.userData.gradingKey,
            lamps: adapter.lights.map((light) => light.intensity),
          });
        }
        const original = f.capture();
        const [midnight] = projections.slice(-1);
        const { lighting } = adapter.projection;
        adapter.drawEnvironment({
          ...adapter.projection,
          lighting: {
            ...lighting,
            environment: { ...lighting.environment, gradeColour: "#ff0000" },
          },
        });
        const gradeChangesPixels = original !== f.capture();
        load(midnight);
        adapter.setQuality("high");
        const highGrade = adapter.environmentGrade.value.getHexString();
        // A pack the page has no presentation for is drawn unlit.
        load({
          ...wire,
          pack: { id: "unpresented", version: "1.0.0" },
          simulationTime: "43200000",
        });
        const unlit = [
          adapter.ambient.intensity,
          adapter.ambient.color.getHexString(),
          adapter.environmentGrade.value.getHexString(),
        ];
        return { rows, highGrade, unlit, gradeChangesPixels };
      },
      { projections, wire },
    );
    expect(day.rows.slice(0, 4).map(({ key }) => key)).toEqual(["night", "dawn", "day", "dusk"]);
    expect(day.rows[0]).toMatchObject({
      ambient: Math.PI * 0.4,
      colour: "9caeca",
      background: "192b20",
      fog: "25334c",
      grade: "d6dfff",
      sun: 0,
      moon: Math.PI * 0.25,
      lamps: [1500],
    });
    expect(day.rows[2]).toMatchObject({
      ambient: Math.PI,
      colour: "ffffff",
      background: "3f6b3a",
      fog: "43534b",
      grade: "ffffff",
      sun: Math.PI,
      moon: 0,
      lamps: [],
    });
    for (const index of [1, 3]) {
      expect(day.rows[index].lamps[0]).toBeCloseTo(750, 8);
      expect(day.rows[index].sun).toBeCloseTo(Math.PI / 2, 10);
      expect(day.rows[index].grade).toBe("ffd6b0");
    }
    // Continuous: a second either side of dawn and dusk moves the sun and ambient by almost nothing.
    for (const [before, after] of [
      [4, 5],
      [6, 7],
    ])
      for (const light of ["sun", "ambient"])
        expect(Math.abs(day.rows[before][light] - day.rows[after][light])).toBeLessThan(0.002);
    expect(new Set(day.rows.slice(0, 3).map(({ image }) => image)).size).toBe(3);
    expect([day.rows[8].image === day.rows[0].image, day.gradeChangesPixels]).toEqual([true, true]);
    expect([day.highGrade, day.unlit]).toEqual(["d6dfff", [Math.PI, "ffffff", "ffffff"]]);
    expect(sliderErrors).toEqual([]);
    // Context loss: the page releases the renderer as the shell does, and its retry rebuilds it
    // from the retained snapshot on a new canvas.
    const released = () =>
      page.evaluate(() => {
        const parent = document.querySelector("#scene");
        parent.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
        globalThis.dispatchEvent(new Event("scroll"));
        return [
          parent.querySelectorAll("canvas").length,
          parent.contains(globalThis.lostCanvas),
          globalThis.boundsReads > 0,
        ];
      });
    const retained = await page.evaluate(() => {
      const adapter = globalThis.fixtureRenderer.adapter;
      globalThis.lostAdapter = adapter;
      globalThis.lostCanvas = adapter.renderer.domElement;
      globalThis.boundsReads = 0;
      const update = adapter.refreshBounds.bind(adapter);
      adapter.refreshBounds = () => {
        globalThis.boundsReads += 1;
        update();
      };
      return String(globalThis.fixtureRenderer.snapshot.revision);
    });
    expect(await released()).toEqual([1, true, true]);
    await page.evaluate(() => {
      globalThis.boundsReads = 0;
      const adapter = globalThis.lostAdapter;
      // Three ignores device.destroy(), so WebGPU loss is injected through its notification.
      if (adapter.backend === "webgpu")
        adapter.renderer.onDeviceLost({
          api: "WebGPU",
          message: "injected device loss",
          reason: "unknown",
          originalEvent: null,
        });
      else adapter.renderer.getContext().getExtension("WEBGL_lose_context").loseContext();
    });
    await expect
      .poll(() => page.evaluate(() => globalThis.fixtureRenderer.unavailable))
      .toEqual(["renderer_unavailable"]);
    const lost = await page.evaluate(() => [
      document.querySelector("#status").textContent,
      globalThis.fixtureRenderer.reports.filter(({ category }) => category === "context_lost"),
    ]);
    expect([...lost, await released()]).toEqual([
      "Canvas unavailable",
      [{ name: "client_errors", category: "context_lost", value: 1 }],
      [0, false, false],
    ]);
    await page.evaluate(() => globalThis.fixtureRenderer.retry());
    // The new renderer's ready callback loads the retained snapshot; drawing is proven above, so
    // this waits for the load rather than a second shader compilation.
    await page.waitForFunction(() => globalThis.fixtureRenderer.adapter.projection !== undefined);
    expect(
      await page.evaluate(() => {
        const adapter = globalThis.fixtureRenderer.adapter;
        const canvases = document.querySelectorAll("#scene canvas");
        return [
          canvases.length,
          canvases[0] !== globalThis.lostCanvas && canvases[0] === adapter.renderer.domElement,
          adapter.backend,
          String(adapter.projection.revision),
        ];
      }),
    ).toEqual([1, true, backend, retained]);
    await page.close();
    // Output sizing on a DPR-3 phone filling the viewport (moved from golden-states, issue 619): the
    // renderer arrives at the low tier, each tier's canvas is the host scaled by the device pixel
    // ratio under its pixel cap (low 512,000, medium 1,000,000, high 3,000,000) with low's scene pass
    // at half of it, the camera frames the host, and the selection's label pass stays at full size.
    const phone = await open("viewport.html?content=none", { width: 390, height: 844 }, 3);
    const errors = [];
    phone.on("pageerror", (error) => errors.push(error.message));
    const viewed = () =>
      phone.evaluate(async () => {
        const adapter = globalThis.fixtureRenderer.adapter;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const size = (target) => [target.width, target.height];
        return {
          tier: adapter.tier,
          output: size(adapter.canvas),
          css: [adapter.canvas.clientWidth, adapter.canvas.clientHeight],
          scene: size(adapter.scenePass.renderTarget),
          bytes: adapter.metrics.textureBytes,
          camera: [
            adapter.camera.left,
            adapter.camera.right,
            adapter.camera.top,
            adapter.camera.bottom,
          ],
        };
      });
    expect((await viewed()).tier).toBe("low");
    await phone.evaluate(() => globalThis.fixtureRenderer.select("object-fixture"));
    await expect
      .poll(() =>
        phone.evaluate(() => {
          const adapter = globalThis.fixtureRenderer.adapter;
          const labels = adapter.scene.children.filter((child) =>
            ["selection-pill", "selection-label"].includes(child.name),
          );
          const size = (target) => [target.width, target.height];
          return [
            labels.length,
            size(adapter.scenePass.renderTarget).map(
              (value, i) => value === Math.floor(size(adapter.labelPass.renderTarget)[i] / 2),
            ),
            size(adapter.labelPass.renderTarget).map(
              (value, i) => value === size(adapter.canvas)[i],
            ),
            labels.some((label) => label.layers.test(adapter.camera.layers)),
            labels.every((label) => !adapter.scenePass._layers.test(label.layers)),
            labels.every((label) => adapter.labelPass._layers.test(label.layers)),
          ];
        }),
      )
      .toEqual([2, [true, true], [true, true], true, true, true]);
    const caps = { low: 512_000, medium: 1_000_000, high: 3_000_000 };
    const textureMiB = { low: 16, medium: 64, high: 192 };
    const halfWidth = Math.max(320, (200 * 390) / 844);
    const halfHeight = Math.max(200, (320 * 844) / 390);
    for (const tier of ["low", "medium", "high"]) {
      await phone.evaluate((tier) => globalThis.fixtureRenderer.setQuality(tier), tier);
      const scale = Math.min(3, Math.sqrt(caps[tier] / (390 * 844)));
      const output = [Math.floor(390 * scale), Math.floor(844 * scale)];
      const result = await viewed();
      expect(result).toMatchObject({
        tier,
        output,
        css: [390, 844],
        scene: output.map((value) => Math.floor(value * (tier === "low" ? 0.5 : 1))),
        camera: [-halfWidth, halfWidth, halfHeight, -halfHeight],
      });
      expect(result.bytes > 0 && result.bytes <= textureMiB[tier] * 1024 * 1024).toBe(true);
    }
    await phone.setViewportSize({ width: 800, height: 400 });
    await expect.poll(async () => (await viewed()).camera).toEqual([-400, 400, 200, -200]);
    await phone.setViewportSize({ width: 320, height: 200 });
    await expect.poll(async () => (await viewed()).output).toEqual([960, 600]);
    expect(errors).toEqual([]);
    await phone.close();
  },
  120_000,
);
