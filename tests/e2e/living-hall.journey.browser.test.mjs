import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { PostgreSqlFlashbackReader } from "../../apps/runtime/src/flashback.ts";
import { PostgreSqlCausalInspector } from "../../apps/runtime/src/inspector.ts";
import {
  PostgreSqlEntitySelectionReader,
  PostgreSqlLivingSceneReader,
  PostgreSqlViewedSpaceReader,
  PostgreSqlWorldStatusReader,
  readWorldDirectory,
  readWorldReadiness,
} from "../../apps/runtime/src/observation.ts";
import { RuntimeWorker } from "../../apps/runtime/src/worker.ts";
import { PostgreSqlCommandOwner } from "../../apps/runtime/src/world-commands.ts";
import { livingHallAuthentication } from "../../apps/runtime/test/living-hall-fixture.ts";
import {
  advanceCommand,
  commandRequest,
  provisionTestWorld,
  truthOf,
  withClient,
} from "../../apps/runtime/test/world-fixture.ts";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "../../apps/runtime/test/world-owner/native-harness.ts";
import { createServer } from "../../apps/web/node_modules/vite/dist/node/index.js";
import { executeWorldCommand } from "../../packages/application/src/index.ts";
import {
  decodeLivingScene,
  decodeWorldBootState,
  SCENE_CREDENTIAL_PREFIX,
  SCENE_PROTOCOL,
} from "../../packages/contracts/src/index.ts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
} from "../../packages/persistence/src/index.ts";
import { decodeResource } from "../../packages/world-pack-sdk/src/index.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
process.env.CLOCKGROVE_WORLD_SHELL = path.join(root, "worlds/fixture/reference/shell.json");
const BACKENDS = process.env.CLOCKGROVE_RENDERER_PROOF
  ? [process.env.CLOCKGROVE_RENDERER_PROOF]
  : ["webgpu", "webgl2"];
function createWorkerServer(worker, nativeOrigin) {
  return createServer({
    root: path.join(root, "apps/web"),
    configFile: path.join(root, "apps/web/vite.config.ts"),
    server: {
      host: "127.0.0.1",
      port: 0,
      proxy: {
        "/v1/projection": { target: nativeOrigin, ws: true },
        // Talk's durable turns run in the native owner's actor Durable Objects.
        "/v1/runtime/talk": nativeOrigin,
        "/v1/runtime/turns": nativeOrigin,
        "/v1/runtime/conversations": nativeOrigin,
      },
    },
    plugins: [
      {
        name: "local-worker-http-surface",
        transform(code, id) {
          if (id.split("?")[0] === path.join(root, "apps/web/src/scene-api.ts"))
            return {
              code: `${code}
const replaceHall = SceneSession.prototype.replace;
SceneSession.prototype.replace = function (...args) {
  if (globalThis.hallSession !== this) {
    globalThis.hallTransitions = [];
    this.queries.getQueryCache().subscribe(({ type, query }) => {
      if (query.state.error) globalThis.hallQueryError = query.state.error.message;
      if (type === "updated" && query.queryKey[1] === "projection" && query.state.data)
        globalThis.hallTransitions.push([query.state.data.status, query.state.data.scene?.revision ?? null]);
    });
  }
  globalThis.hallSession = this;
  return replaceHall.apply(this, args);
};`,
              map: null,
            };
          // Records each boot value in wire form with the presented revision and open scene sockets.
          if (id.split("?")[0] === path.join(root, "apps/web/src/scene-state.ts"))
            return {
              code: `${code}
const hallSockets = [];
globalThis.WebSocket = class extends globalThis.WebSocket {
  constructor(...args) {
    super(...args);
    hallSockets.push(this);
  }
};
globalThis.hallBoots = [];
useWorldBoot.subscribe(({ boot }) => globalThis.hallBoots.push([
  JSON.parse(JSON.stringify(boot, (_, value) => (typeof value === "bigint" ? String(value) : value))),
  globalThis.hallPresentedRevision ?? null,
  hallSockets.filter((socket) => new URL(socket.url).pathname === "/v1/projection" && socket.readyState !== WebSocket.CLOSED).length,
]));`,
              map: null,
            };
          // §17: the bounded client measurement ring, read to assert the points this journey drives.
          if (id.split("?")[0] === path.join(root, "apps/web/src/measurements.ts"))
            return {
              code: `${code}\nglobalThis.hallMeasurements = clientMeasurements;`,
              map: null,
            };
          // §16: while hallThrowRender is set, the hall's entity list throws as it renders.
          if (id.split("?")[0] === path.join(root, "apps/web/src/text-scene.tsx"))
            return {
              code: `${code}
const renderEntities = TextSceneEntities;
TextSceneEntities = (props) => {
  if (globalThis.hallThrowRender) throw new Error("injected hall component fault");
  return renderEntities(props);
};`,
              map: null,
            };
          if (id.split("?")[0] !== path.join(root, "apps/web/src/renderer.ts")) return;
          return {
            code: `${process.env.CLOCKGROVE_RENDERER_PROOF === "webgl2" ? code.replace("new THREE.WebGPURenderer({", "new THREE.WebGPURenderer({ forceWebGL: true,") : code}
const { loadSnapshot: originalPresent, draw: originalDraw } = ThreeWorldSceneAdapter.prototype;
ThreeWorldSceneAdapter.prototype.draw = function (...args) {
  originalDraw.apply(this, args);
  if (this.scene && this.projection) globalThis.hallDrawnRevision = String(this.projection.revision);
};
globalThis.hallRendererHookRegistered = true;
globalThis.hallRendererPresentInvoked = false;
ThreeWorldSceneAdapter.prototype.loadSnapshot = function (...args) {
  globalThis.hallRendererPresentInvoked = true;
  globalThis.hallAdapter = this;
  if (globalThis.hallFailPresent) throw new Error("presentation assets unavailable");
  originalPresent.apply(this, args);
  globalThis.hallPresentedRevision = String(args[0].revision);
};
`,
            map: null,
          };
        },
        configureServer(vite) {
          for (const endpoint of [
            "/v1/runtime/scene",
            "/v1/runtime/entity",
            "/v1/runtime/why",
            "/v1/runtime/causal-chain",
            "/v1/runtime/flashback",
            "/v1/runtime/world-directory",
            "/v1/runtime/world-readiness",
            "/v1/runtime/viewed-space",
            "/v1/runtime/world-status",
          ])
            vite.middlewares.use(endpoint, async (request, response, next) => {
              try {
                const chunks = [];
                for await (const chunk of request) chunks.push(chunk);
                const result = await worker.fetch(
                  new Request(new URL(endpoint, "http://local.test"), {
                    method: request.method,
                    headers: request.headers,
                    body: Buffer.concat(chunks),
                  }),
                );
                response.writeHead(result.status, Object.fromEntries(result.headers));
                response.end(await result.text());
              } catch (error) {
                next(error);
              }
            });
        },
      },
    ],
  });
}

// The scene's isometric geometry by the test's own formula (apps/web/docs/scene.md): metres from
// fixed-point poses, 2:1 at 12.5 px per metre, camera centred on the projected entities.
const metresPerUnit = { meter: 1, metre: 1, millimeter: 0.001, millimetre: 0.001 };
function grounded(scene) {
  return scene.entities.flatMap((entity) => {
    const frame = scene.frames.find((candidate) => candidate.frameId === entity.pose.frameId);
    if (frame?.version !== entity.pose.frameVersion) return [];
    const [x, y, z = 0] = entity.pose.coordinates.map(
      (value) =>
        (Number(value) / 10 ** frame.unit.fractionalDigits) * (metresPerUnit[frame.unit.name] ?? 1),
    );
    return [{ entity, x, y, z: frame.dimensions === 3 ? z : 0 }];
  });
}
function isoPoint(scene, objectId) {
  const at = grounded(scene).find(({ entity }) => entity.objectId === objectId);
  if (!at) throw new Error(`missing ${objectId}`);
  return { x: (at.x + at.y) * 12.5, y: (at.x - at.y) * 6.25 - at.z * 12.5 };
}
function isoCentre(scene) {
  const points = grounded(scene).map(({ entity }) => isoPoint(scene, entity.objectId));
  const middle = (values) => (Math.min(...values) + Math.max(...values)) / 2;
  return [middle(points.map(({ x }) => x)), middle(points.map(({ y }) => y))];
}
// issue 21: the golden's puddle sites (packages/assets/src/scene.ts), by the test's own reading of
// the pack's path graph: one per edge, at its integer midpoint, in isometric world pixels.
async function puddleSites() {
  const { anchorGraph } = JSON.parse(
    await readFile(
      path.join(root, "worlds/fixture/reference/resources/spaces/neighborhood.json"),
      "utf8",
    ),
  );
  const at = new Map(
    anchorGraph.anchors.map(({ anchorId, coordinates }) => [
      anchorId,
      coordinates.map(({ $bigint }) => Number($bigint)),
    ]),
  );
  return anchorGraph.edges
    .map(({ from, to }) => {
      const [x, y] = at.get(from).map((value, axis) => Math.floor((value + at.get(to)[axis]) / 2));
      return [(x + y) / 80, (x - y) / 160];
    })
    .sort(([a, b], [c, d]) => a - c || b - d);
}
// Each drawn effect's role, place and whether it shows and animates.
const effectState = (viewer) =>
  viewer.evaluate(() =>
    globalThis.hallAdapter.effects.map(({ role, sprite }) => ({
      role,
      at: [sprite.position.x, -sprite.position.y],
      shown: sprite.visible && sprite.material.opacity === 1,
      playing: sprite.userData.playing,
    })),
  );
const shownRoles = async (viewer) =>
  [...new Set((await effectState(viewer)).filter(({ shown }) => shown).map(({ role }) => role))]
    .sort()
    .join();
// issue 20: each resident's drawn atlas strip (`assetId/animationFamily`), beside its committed
// routine and movement read from PostgreSQL.
async function residentActivity(viewer, environment, authorization, scope) {
  const drawn = await viewer.evaluate(() =>
    Object.fromEntries([...globalThis.hallAdapter.drawn].map(([id, { key }]) => [id, key])),
  );
  const { document } = await withClient(environment, (client) =>
    new PostgreSqlCommandOwner(client).reader.hydrate(authorization, scope),
  );
  return ["fixture.companion", "fixture.dependent", "fixture.keeper"].map((objectId) => {
    const entity = document.state.entities.find((candidate) => candidate.objectId === objectId);
    return [
      drawn[objectId],
      entity?.selectedAction?.kind ?? null,
      entity?.movement?.status ?? null,
    ];
  });
}
/** Nearest the south-east viewer first, then elevation, then object id; unplaced entities last. */
function pickOrdered(scene) {
  const placed = grounded(scene)
    .sort(
      (a, b) =>
        b.x - b.y - (a.x - a.y) || b.z - a.z || (a.entity.objectId < b.entity.objectId ? -1 : 1),
    )
    .map(({ entity }) => entity);
  return [...placed, ...scene.entities.filter((entity) => !placed.includes(entity))];
}

const observeHall = async (backend) => {
  if (!isNativeWorldOwnerChild()) {
    const previous = process.env.CLOCKGROVE_RENDERER_PROOF;
    process.env.CLOCKGROVE_RENDERER_PROOF = backend;
    try {
      await runNativeWorldOwnerProcess(
        "tests/e2e/living-hall.journey.browser.test.mjs",
        "fixture/reference",
        {
          vitestConfig: "tests/ci/vitest.browser.config.ts",
          timeoutMs: 150_000,
          inheritOutput: true,
          prepare: async (fixture) => {
            await truthOf(fixture)(
              `INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) SELECT DISTINCT tenant_id,'principal-outsider' FROM clockgrove.world_memberships;
          INSERT INTO clockgrove.world_memberships
          (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-browser-operator','persona-browser-operator',roles,
          ARRAY['runtime:world-command','runtime:world-clock'],privacy_ceiling,committed_at FROM clockgrove.world_memberships;
          UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe'] WHERE principal_id='principal-runtime';
          UPDATE clockgrove_auth.session SET token='hall-inspect' WHERE token='local-reader-session'`,
            );
          },
        },
      );
    } finally {
      if (previous === undefined) delete process.env.CLOCKGROVE_RENDERER_PROOF;
      else process.env.CLOCKGROVE_RENDERER_PROOF = previous;
    }
    return;
  }
  await withNativeWorldOwner(async (native) => {
    const { fixture, world } = native;
    const provisioned = await provisionTestWorld(fixture, world, "principal-runtime");
    const auth = livingHallAuthentication(provisioned);
    const attachments = async (scope) =>
      (
        await native.request(
          `/scene/attachments?${new URLSearchParams(scope)}`,
          null,
          "hall-inspect",
        )
      ).body;
    expect(
      (
        await native.request(
          "/autonomous/configure",
          { scope: auth.scope, wallTime: "0", commandLimit: 4, enabled: false, schedule: false },
          "outsider-session-token",
        )
      ).status,
    ).toBe(200);
    const commit = async (command) => {
      const { status, body } = await native.submit(command, {}, "outsider-session-token");
      expect(status, JSON.stringify(body)).toBe(200);
    };
    const truth = truthOf(fixture);
    const membershipGrants =
      "SELECT array_to_json(ARRAY(SELECT unnest(grants) ORDER BY 1))::text FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'";
    expect(JSON.parse(await truth(membershipGrants))).toEqual(["runtime:world-observe"]);
    const partitionId = provisioned.partition.route.partitionId;
    const durable = () =>
      truth(
        `SELECT revision || '|' || simulation_time FROM clockgrove.partition_states WHERE partition_id = '${partitionId}'`,
      );
    const commands = () => truth("SELECT count(*) FROM clockgrove.command_receipts");
    const before = await durable();
    await withClient(fixture.environment, async (client) => {
      const bindings = {
        inspector: {
          inspect: (...args) =>
            withClient(fixture.environment, (requestClient) =>
              new PostgreSqlCausalInspector(requestClient).inspect(...args),
            ),
          recordedWhy: (...args) =>
            withClient(fixture.environment, (requestClient) =>
              new PostgreSqlCausalInspector(requestClient).recordedWhy(...args),
            ),
          deny: (input, principalId, denial) =>
            withClient(fixture.environment, (requestClient) =>
              new PostgreSqlCausalInspector(requestClient).deny(input, principalId, denial),
            ),
        },
        flashback: {
          inspect: (...args) =>
            withClient(fixture.environment, (requestClient) =>
              new PostgreSqlFlashbackReader(
                requestClient,
                new PostgreSqlCausalInspector(requestClient),
                { artifacts: new PostgreSqlArtifactStore(requestClient), decodeResource },
              ).inspect(...args),
            ),
          deny: (input, principalId, denial) =>
            withClient(fixture.environment, (requestClient) =>
              new PostgreSqlCausalInspector(requestClient).deny(input, principalId, denial),
            ),
        },
        getSpace: () => {
          throw new Error("observation must not create a command owner");
        },
        changeViewedSpace: (request, authorize) =>
          withClient(fixture.environment, (requestClient) =>
            new PostgreSqlViewedSpaceReader(requestClient).change(request, authorize),
          ),
        worldDirectory: (principalId) =>
          withClient(
            fixture.environment,
            (requestClient) => readWorldDirectory(requestClient, principalId),
            "clockgrove",
            "clockgrove_world_reader",
          ),
        worldReadiness: (principalId, scope) =>
          withClient(
            fixture.environment,
            (requestClient) => readWorldReadiness(requestClient, principalId, scope),
            "clockgrove",
            "clockgrove_world_reader",
          ),
        observation: {
          observe: (scope, context) =>
            withClient(fixture.environment, (requestClient) =>
              new PostgreSqlLivingSceneReader(
                new PostgreSqlWorldOwnerReader(requestClient),
              ).observe(scope, context),
            ),
          select: (input, context) =>
            withClient(fixture.environment, (requestClient) =>
              new PostgreSqlEntitySelectionReader(requestClient).select(input, context, 100n),
            ),
          status: (scope, context) =>
            withClient(fixture.environment, (requestClient) =>
              new PostgreSqlWorldStatusReader(requestClient).read(scope, context),
            ),
        },
      };
      const observerTelemetry = [];
      const observerLogger = { log: (record) => observerTelemetry.push(record) };
      const worker = new RuntimeWorker(auth.authenticator, bindings, observerLogger);
      const resume = {
        ...advanceCommand(world, "browser-clock-resume", 0n, null),
        type: "ResumeWorld",
        payload: { schemaVersion: 1 },
      };
      expect(
        (
          await executeWorldCommand(
            { ...commandRequest(provisioned, resume), trustedWallTime: () => 0n },
            {
              journal: new PostgreSqlWorldCommandJournal(client),
              behavior: provisioned.behavior,
            },
          )
        ).outcome,
      ).toBe("committed");
      let beforeCommands = await commands();
      let sceneRequests = 0;
      const server = await createWorkerServer(
        {
          fetch(request) {
            if (new URL(request.url).pathname === "/v1/runtime/scene") sceneRequests += 1;
            return worker.fetch(request);
          },
        },
        await native.origin(),
      );
      let browser;
      try {
        await server.listen();
        const address = server.httpServer.address();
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
        const page = await browser.newPage();
        page.on("console", (message) => observerTelemetry.push(message.text()));
        page.on("pageerror", (error) => observerTelemetry.push(error.message));
        await page.addInitScript(() => {
          globalThis.WebSocket = class extends WebSocket {
            constructor(...args) {
              super(...args);
              globalThis.hallCurrentSocket = this;
            }
          };
        });
        // Turning Chromium interception on races the next request, which then bypasses the
        // route and its request event; this route keeps it on so later routes only swap handlers.
        await page.route("**/v1/runtime/**", (route) => route.continue());
        let navigations = 0;
        page.on("framenavigated", (frame) => {
          if (frame === page.mainFrame()) navigations += 1;
        });
        const origin = `http://127.0.0.1:${address.port}`;
        const routeOf = (scope) =>
          `/worlds/${scope.tenantId}/${scope.worldId}/${scope.timelineId}/${scope.spaceId}`;
        // Each boot value the shell held since the last call, decoded by the contract.
        const bootsOf = async (target) =>
          (await target.evaluate(() => globalThis.hallBoots.splice(0))).map(
            ([value, presented, openSockets]) => {
              const boot = decodeWorldBootState(value);
              return [
                boot.state,
                boot.route ?? routeOf(boot.scope),
                boot.projectionRevision?.toString() ?? null,
                boot.reason ?? null,
                presented,
                openSockets,
              ];
            },
          );
        // Expected order is the literal milestone list of wave plan §6.5; joining_space follows
        // retirement of every earlier scene socket.
        const progression = (where, revision, openBefore, ending) => [
          ["route_resolving", where, null, null, null, openBefore],
          ["identity_resolved", where, null, null, null, openBefore],
          ["membership_authorized", where, null, null, null, openBefore],
          ["joining_space", where, null, null, null, 0],
          ["snapshot_ready", where, revision, null, null, 1],
          ...ending,
        ];
        // The webgl2 run keeps only the steps that read the canvas or the renderer adapter; the
        // transport, shell and boot claims hold whatever the backend and run on webgpu only.
        const core = backend === "webgpu";
        // S12: the renderer's atlas is held, so the snapshot arrives before critical assets.
        const { promise: atlasGate, resolve: releaseAtlas } = Promise.withResolvers();
        const { promise: atlasHeld, resolve: holdingAtlas } = Promise.withResolvers();
        if (core)
          await page.route(
            "**/fixture-world.png",
            async (route) => {
              holdingAtlas();
              await atlasGate;
              await route.continue();
            },
            { times: 1 },
          );
        await page.goto(`${origin}${routeOf(auth.scope)}`);
        await page.getByRole("heading", { name: "Fixture World", level: 1 }).waitFor();
        await page.getByLabel("Local session credential").fill("hall-inspect");
        const sockets = [];
        const received = [];
        const sent = [];
        page.on("websocket", (socket) => {
          // Vite's HMR socket is not a scene socket; only scene sockets are observed.
          if (new URL(socket.url()).pathname !== "/v1/projection") return;
          expect(sockets.map((previous) => previous.isClosed())).toEqual(
            Array(sockets.length).fill(true),
          );
          sockets.push(socket);
          socket.on("framereceived", ({ payload }) => received.push(JSON.parse(String(payload))));
          socket.on("framesent", ({ payload }) => sent.push(JSON.parse(String(payload))));
        });
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Network.enable");
        await page.evaluate(() => {
          globalThis.hallTransitions = [];
        });
        const handshakes = Promise.all(
          [
            "Network.webSocketWillSendHandshakeRequest",
            "Network.webSocketHandshakeResponseReceived",
          ].map((event) => new Promise((resolve) => cdp.once(event, resolve))),
        );
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        const [{ request: upgradeRequest }, { response: upgradeResponse }] = await handshakes;
        if (core) {
          const [requestHeaders, responseHeaders] = [upgradeRequest, upgradeResponse].map(
            ({ headers }) =>
              Object.fromEntries(
                Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
              ),
          );
          expect(requestHeaders["sec-websocket-protocol"]).toBe(
            `${SCENE_PROTOCOL}, ${SCENE_CREDENTIAL_PREFIX}hall-inspect`,
          );
          expect(requestHeaders.cookie).toBeUndefined();
          expect(responseHeaders["sec-websocket-protocol"]).toBe(SCENE_PROTOCOL);
          const url = new URL(sockets[0].url());
          expect([
            sockets.length,
            url.pathname,
            url.username,
            url.password,
            [...url.searchParams.entries()],
          ]).toEqual([1, "/v1/projection", "", "", Object.entries(auth.scope)]);
          // S12: while the route holds the atlas request: snapshot ready, no later milestone, no
          // presentation and no canvas; releasing it recovers to scene_ready below.
          await atlasHeld;
          await page.getByText(/^Arrival: snapshot ready at revision /u).waitFor();
          expect(
            await page.evaluate(() => [
              globalThis.hallBoots.at(-1)[0].state,
              globalThis.hallBoots.some(([boot]) =>
                ["critical_assets_ready", "scene_ready", "text_ready"].includes(boot.state),
              ),
              globalThis.hallRendererPresentInvoked,
              document.querySelector(".rw-shell").dataset.canvas,
            ]),
          ).toEqual(["snapshot_ready", false, false, "false"]);
          releaseAtlas();
        }
        const first = decodeLivingScene(
          (await native.request("/v1/runtime/scene", { version: 1, ...auth.scope }, "hall-inspect"))
            .body,
        );
        expect([first.revision, first.simulationTime]).toEqual(before.split("|"));
        // Playwright reports each socket frame to this process asynchronously, so a frame is read
        // from the capture only once it has arrived there, never at a fixed point in the journey.
        const captured = async (type) => {
          await expect.poll(() => received.some((message) => message.type === type)).toBe(true);
          return received.find((message) => message.type === type);
        };
        const committedOutput = () =>
          page.evaluate(() => [
            globalThis.hallSession.queries.getQueryData(["living-scene", "projection"])?.scene,
            globalThis.hallDrawnRevision,
          ]);
        await expect.poll(committedOutput).toEqual([first, first.revision]);
        const snapshot = await captured("snapshot");
        // Signed out, the routed boot holds route_resolving; scene_ready follows the presentation.
        const routed = routeOf(auth.scope);
        const arrivalBoots = await bootsOf(page);
        if (core)
          expect([
            arrivalBoots,
            (await page.getByRole("status").allTextContents())[1].replace(
              /^World arrival:/u,
              "Arrival:",
            ),
          ]).toEqual([
            [
              ["route_resolving", routed, null, null, null, 0],
              ...progression(routed, first.revision, 0, [
                ["critical_assets_ready", routed, first.revision, null, null, 1],
                ["scene_ready", routed, first.revision, null, first.revision, 1],
              ]),
            ],
            `Arrival: scene ready at revision ${first.revision}.`,
          ]);
        expect(first.privacyClass).toBe("public_scene");
        expect(first.weather).toEqual({ rainIntensity: world.birth.state.weather.rainIntensity });
        expect(first.entities.map((entity) => entity.objectId)).toEqual(
          world.birth.state.entities
            .filter((entity) => entity.spaceId === auth.scope.spaceId)
            .map((entity) => entity.objectId)
            .sort(),
        );
        const scene = page.getByRole("region", { name: "Living scene" });
        await scene.getByText(`Canonical revision: ${first.revision}`, { exact: true }).waitFor();
        expect(await commands()).toBe(beforeCommands);
        await expect
          .poll(() => page.evaluate(() => globalThis.hallRendererHookRegistered))
          .toBe(true);
        await expect
          .poll(() => page.evaluate(() => globalThis.hallRendererPresentInvoked))
          .toBe(true);
        await page.locator("canvas").waitFor();
        expect(await page.locator("canvas").count()).toBe(1);
        // Renderer correctness: the canvas is drawn by the backend this run forces, on SwiftShader.
        const adapterIdentity = await page.evaluate(() => {
          const adapter = globalThis.hallAdapter;
          return {
            backend: adapter.backend,
            architecture: adapter.renderer.backend.device?.adapterInfo.architecture,
            renderer:
              adapter.backend === "webgl2"
                ? adapter.renderer
                    .getContext()
                    .getParameter(
                      adapter.renderer.getContext().getExtension("WEBGL_debug_renderer_info")
                        .UNMASKED_RENDERER_WEBGL,
                    )
                : adapter.renderer.backend.device.adapterInfo.description,
          };
        });
        expect(adapterIdentity.backend).toBe(backend);
        if (backend === "webgpu") expect(adapterIdentity.architecture).toBe("swiftshader");
        else expect(adapterIdentity.renderer).toMatch(/SwiftShader/i);
        process.stdout.write(`Renderer correctness: ${JSON.stringify(adapterIdentity)}\n`);
        // issue 20: the live hall draws the pack's bound sprites (worlds/fixture/reference/presentation.json);
        // unbound entities keep a placeholder marker.
        expect(
          await page.evaluate(() =>
            Object.fromEntries(
              [...globalThis.hallAdapter.drawn]
                .map(([id, { key, body }]) => [id, key ?? body.geometry.type])
                .sort(([a], [b]) => (a < b ? -1 : 1)),
            ),
          ),
        ).toEqual({
          "fixture.cedar": "tree/static",
          "fixture.cedar-hollow": "CircleGeometry",
          "fixture.den": "den/static",
          "fixture.den-stash": "CircleGeometry",
          "fixture.fence-gate": "CircleGeometry",
          "fixture.companion": "companion/idle",
          "fixture.herb": "plant/static",
          "fixture.dependent": "dependent/idle",
          "fixture.pantry-bin": "CircleGeometry",
          "fixture.porch": "CircleGeometry",
          "fixture.sky": "CircleGeometry",
          "fixture.snack-dish": "feeder/static",
          "fixture.keeper": "keeper/idle",
          "fixture.trash-can": "trash-can/static",
          "fixture.water-bowl": "CircleGeometry",
        });
        const activity = (viewer) =>
          residentActivity(viewer, fixture.environment, provisioned.authorization, auth.scope);
        expect(await activity(page)).toEqual([
          ["companion/idle", null, null],
          ["dependent/idle", null, null],
          ["keeper/idle", null, null],
        ]);
        expect(
          (
            await executeWorldCommand(
              {
                ...commandRequest(provisioned, {
                  ...resume,
                  type: "PauseWorld",
                  commandId: "browser-clock-pause",
                }),
                trustedWallTime: () => 0n,
              },
              {
                journal: new PostgreSqlWorldCommandJournal(client),
                behavior: provisioned.behavior,
              },
            )
          ).outcome,
        ).toBe("committed");
        expect(await commands()).toBe((BigInt(beforeCommands) + 1n).toString());
        beforeCommands = await commands();
        let ordinaryRevision;
        let initialSocketCount;
        if (core) {
          // A committed command reaches the open socket as a patch and is drawn at its revision.
          const ordinary = {
            ...advanceCommand(world, "command-hall-ordinary", 0n, null),
            type: "world.weather.set",
            payload: { schemaVersion: 2, rainIntensity: 6000 },
          };
          await commit(ordinary);
          const [committedRevision, ordinaryTime] = (await durable()).split("|");
          ordinaryRevision = committedRevision;
          expect(ordinaryRevision).toBe((BigInt(first.revision) + 1n).toString());
          expect(ordinaryTime).toBe(first.simulationTime);
          await scene
            .getByText(`Canonical revision: ${ordinaryRevision}`, { exact: true })
            .waitFor();
          await scene.getByText("Rain intensity: 6000", { exact: true }).waitFor();
          const { payload: patch } = await captured("patch");
          expect([snapshot.payload.revision, patch.fromRevision, patch.toRevision]).toEqual([
            first.revision,
            first.revision,
            ordinaryRevision,
          ]);
          const ordinaryScene = {
            ...first,
            revision: ordinaryRevision,
            weather: { rainIntensity: 6000 },
          };
          await expect.poll(committedOutput).toEqual([ordinaryScene, ordinaryRevision]);
          expect(navigations).toBe(1);
          // A real transport interruption retires the old owner, then resumes the acknowledged state.
          initialSocketCount = sockets.length;
          await page.evaluate(() => globalThis.hallCurrentSocket.close());
          await expect.poll(() => sockets.length).toBe(initialSocketCount + 1);
          await expect
            .poll(async () =>
              (await attachments(auth.scope)).map((attachment) => attachment.acknowledgedRevision),
            )
            .toEqual([ordinaryRevision]);
        }
        const advance = advanceCommand(
          world,
          "command-hall-advance",
          world.birth.state.simulationTime + 120_000n,
          null,
        );
        await commit(advance);
        const weather = {
          ...advanceCommand(world, "command-hall-rain", 0n, null),
          type: "world.weather.set",
          payload: { schemaVersion: 2, rainIntensity: 9000 },
        };
        await commit(weather);
        const [revision, simulationTime] = (await durable()).split("|");
        if (revision === undefined || simulationTime === undefined)
          throw new Error("missing durable state");
        if (core) expect(BigInt(revision) > BigInt(ordinaryRevision) + 1n).toBe(true);
        await scene.getByText(`Canonical revision: ${revision}`, { exact: true }).waitFor();
        await scene.getByText(`Canonical time: ${simulationTime}`, { exact: true }).waitFor();
        await scene.getByText("Rain intensity: 9000", { exact: true }).waitFor();
        // issue 20: once it rains, the residents who chose shelter play the shelter strip.
        await expect
          .poll(() => activity(page))
          .toEqual([
            ["companion/shelter", "seek-shelter", null],
            ["dependent/shelter", "seek-shelter", "completed"],
            ["keeper/idle", "stay", null],
          ]);
        // issue 21: under PostgreSQL's rain at its night clock, puddles lie on the paths' midpoints
        // and the porch lantern and window are lit; the text path says the same.
        expect(Number(BigInt(simulationTime) % 86_400_000n) < 21_600_000).toBe(true);
        await expect.poll(() => shownRoles(page)).toBe("lantern,puddle,window");
        const effects = await effectState(page);
        const porch = isoPoint(first, "fixture.porch");
        expect([
          effects
            .filter(({ role }) => role === "puddle")
            .map(({ at }) => at)
            .sort(([a, b], [c, d]) => a - c || b - d),
          effects.filter(({ role }) => role !== "puddle").map(({ role, at }) => [role, ...at]),
        ]).toEqual([
          await puddleSites(),
          [
            ["lantern", porch.x, porch.y],
            ["window", porch.x, porch.y],
          ],
        ]);
        await scene.getByText(`Puddles: ${effects.length - 2}`, { exact: true }).waitFor();
        await scene.getByText("Lights: lantern, window lit", { exact: true }).waitFor();
        if (core) {
          // The visible observation and arrival agree with the committed scene.
          await expect
            .poll(() => page.locator("#rw-observation-status").textContent())
            .toContain(
              `Observing revision ${revision}. Canonical time ${simulationTime}. Rain intensity 9000.`,
            );
          expect(await page.getByText(/^Arrival: scene ready at revision /u).textContent()).toBe(
            `Arrival: scene ready at revision ${revision}.`,
          );
          // The HUD shows PostgreSQL's paused clock, the pack's speed and 86 400 000 ms day, and rain.
          const day = 86_400_000n;
          const pad = (value) => value.toString().padStart(2, "0");
          const face = (ms) =>
            `Day ${BigInt(ms) / day + 1n}, ${pad((BigInt(ms) % day) / 3_600_000n)}:${pad(((BigInt(ms) % day) / 60_000n) % 60n)}`;
          const hud = page.getByRole("region", { name: "World clock", exact: true });
          await expect
            .poll(() => hud.locator(":scope > span").allTextContents())
            .toEqual([face(simulationTime), "Paused", "Speed ×1", "Rain 90%"]);
          expect(sockets.length).toBe(initialSocketCount + 1);
          // The live connection status of a ready scene never resets boot.
          expect(await bootsOf(page)).toEqual([]);
          const transitions = await page.evaluate(() => globalThis.hallTransitions);
          expect(
            transitions
              .map(([status]) => status)
              .filter((status, index, all) => status !== all[index - 1]),
          ).toEqual(["connecting", "ready", "degraded", "connecting", "ready"]);
          const applied = transitions.flatMap(([, value]) =>
            value === null ? [] : [BigInt(value)],
          );
          expect(applied).toEqual([...applied].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
          expect([applied[0], applied.at(-1)]).toEqual([BigInt(first.revision), BigInt(revision)]);
          expect(
            sent
              .filter((message) => message.type === "resume")
              .map((message) => [message.lastAppliedRevision, message.assetManifestVersion]),
          ).toEqual([
            [null, 2],
            [ordinaryRevision, 2],
          ]);
          expect(sceneRequests).toBe(0);
          expect(navigations).toBe(1);
          expect(await commands()).toBe((BigInt(beforeCommands) + 3n).toString());
        }
        const held = () =>
          page.evaluate(() =>
            JSON.stringify(
              globalThis.hallSession.queries.getQueryData(["living-scene", "projection"]),
              (_key, value) => (typeof value === "bigint" ? value.toString() : value),
            ),
          );
        const golden = JSON.parse(await held()).scene;
        const { budgets } = JSON.parse(
          await readFile(path.join(root, "apps/web/scene-budgets.json"), "utf8"),
        );
        // Issue 457: patchApplicationMs is the draw of a committed patch. For each of 9 draws the
        // record is cleared, one command is committed (the rain the hall already shows), and the
        // record is read once the page has drawn that revision.
        const patchDraws = [];
        for (let draw = 0; draw < 9; draw += 1) {
          await page.evaluate(() => {
            globalThis.hallAdapter.metrics.patchMs = 0;
          });
          await commit({
            ...weather,
            commandId: `browser-budget-patch-${draw}`,
            payload: { schemaVersion: 2, rainIntensity: 9000 },
          });
          const patchedRevision = (await durable()).split("|")[0];
          await expect
            .poll(() => page.evaluate(() => globalThis.hallDrawnRevision))
            .toBe(patchedRevision);
          patchDraws.push(await page.evaluate(() => globalThis.hallAdapter.metrics.patchMs));
        }
        // Frame time is sampled over one full 120-frame window (FRAME_SAMPLES) after the patches,
        // however long the runner takes to draw it.
        await page.evaluate(() => {
          globalThis.hallAdapter.metrics.frameMs.length = 0;
        });
        await expect
          .poll(() => page.evaluate(() => globalThis.hallAdapter.metrics.frameMs.length))
          .toBe(120);
        const drawnState = await page.evaluate(() => {
          const adapter = globalThis.hallAdapter;
          const camera = adapter.camera;
          const bounds = adapter.bounds;
          const view = {
            left: camera.position.x + camera.left / camera.zoom,
            right: camera.position.x + camera.right / camera.zoom,
            top: -camera.position.y - camera.top / camera.zoom,
            bottom: -camera.position.y - camera.bottom / camera.zoom,
          };
          return {
            byDepth: [...adapter.drawn]
              .sort(([, a], [, b]) => b.body.renderOrder - a.body.renderOrder)
              .map(([objectId]) => objectId),
            camera: [camera.rotation.z, camera.zoom],
            viewport: [adapter.canvas.clientWidth, adapter.canvas.clientHeight],
            bounds: [
              bounds.x + bounds.width / 2,
              bounds.y + bounds.height / 2,
              bounds.width,
              bounds.height,
            ],
            inside:
              view.left >= bounds.x - 0.01 &&
              view.right <= bounds.x + bounds.width + 0.01 &&
              view.top >= bounds.y - 0.01 &&
              view.bottom <= bounds.y + bounds.height + 0.01,
            weather: [adapter.scene.userData.night, adapter.rain.visible, adapter.reducedMotion],
            rainFrames: adapter.atlas.get("rain/loop")?.frames.length ?? 0,
            metrics: adapter.metrics,
          };
        });
        const placed = pickOrdered(golden).filter((entity) =>
          golden.frames.some((frame) => frame.frameId === entity.pose.frameId),
        );
        const points = placed.map((entity) => isoPoint(golden, entity.objectId));
        const extent = (values) => Math.max(...values) - Math.min(...values);
        const timeOfDay = Number(BigInt(golden.simulationTime) % 86_400_000n);
        // Drawn front to back in pick order, under a fixed unrotated camera framed on the hall,
        // with rain shown and animating.
        expect([
          drawnState.byDepth,
          drawnState.camera,
          drawnState.bounds,
          drawnState.inside,
          drawnState.weather,
          drawnState.rainFrames > 1,
        ]).toEqual([
          placed.map((entity) => entity.objectId),
          [0, 1],
          [
            ...isoCentre(golden),
            Math.max(
              extent(points.map(({ x }) => x)) + 320,
              Math.max(640, (400 * drawnState.viewport[0]) / drawnState.viewport[1]) / 0.75,
            ),
            Math.max(
              extent(points.map(({ y }) => y)) + 320,
              Math.max(400, (640 * drawnState.viewport[1]) / drawnState.viewport[0]) / 0.75,
            ),
          ],
          true,
          [timeOfDay < 21_600_000 || timeOfDay >= 64_800_000, true, false],
          true,
        ]);
        // Budgets (plan §9.3) hold on the hall with rain enabled and animating, while every puddle
        // and light shows, the looping ones animating (the window is one static frame).
        const budgetEffects = await effectState(page);
        expect([
          budgetEffects.length,
          budgetEffects.map(({ role, shown, playing }) => [role, shown, playing]),
        ]).toEqual([
          (await puddleSites()).length + 2,
          budgetEffects.map(({ role }) => [role, true, role !== "window"]),
        ]);
        const runtime = drawnState.metrics;
        const frames = [...runtime.frameMs].sort((a, b) => a - b);
        // §17: the animating page reports its frame time as frame_ms:p95 points, one per
        // 120-frame window, each a positive interval.
        const framePoints = await page.evaluate(() =>
          globalThis.hallMeasurements.points().filter(({ name }) => name === "frame_ms"),
        );
        expect(framePoints.length).toBeGreaterThan(0);
        for (const { category, value } of framePoints) {
          expect(category).toBe("p95");
          expect(value).toBeGreaterThan(0);
        }
        // Reconnect: from the page observing its scene socket drop to the next ready scene.
        const socketsBeforeReconnect = sockets.length;
        const reconnectMs = await page.evaluate(
          () =>
            new Promise((resolve) => {
              const session = globalThis.hallSession;
              let dropped;
              const stop = session.subscribe(() => {
                if (session.getSnapshot().status !== "ready") dropped ??= performance.now();
                else if (dropped !== undefined) {
                  stop();
                  resolve(performance.now() - dropped);
                }
              });
              globalThis.hallCurrentSocket.close();
            }),
        );
        const measured = {
          textureBytes: runtime.textureBytes,
          atlasTextureBytes: runtime.atlasTextureBytes,
          firstSceneRenderMs: runtime.firstRenderMs,
          frameTimeMs: frames[Math.floor(frames.length * 0.95)],
          entityCount: runtime.entityCount,
          // Issue 457: a median, because a single wall-clock sample measures scheduler noise on CI.
          // One sub-millisecond draw on two shared cores is sometimes descheduled past 8 ms; the
          // median of 9 committed patch draws still fails when the draw itself passes the budget.
          patchApplicationMs: [...patchDraws].sort((a, b) => a - b)[4],
          reconnectMs,
        };
        process.stdout.write(
          `scene runtime budgets measured: ${JSON.stringify({ backend, ...measured, patchDraws })}\n`,
        );
        // Every committed patch was drawn as a patch, not a rebuild, so its draw is what is measured.
        expect([
          runtime.entityCount,
          frames.length > 0,
          patchDraws.length,
          patchDraws.every((value) => value > 0),
        ]).toEqual([placed.length, true, 9, true]);
        for (const [name, value] of Object.entries(measured))
          expect(
            [name, value <= budgets[name].limit],
            name === "patchApplicationMs"
              ? `patchApplicationMs median of ${JSON.stringify(patchDraws)}`
              : undefined,
          ).toEqual([name, true]);
        await expect.poll(async () => JSON.parse(await held()).status).toBe("ready");
        await expect.poll(() => sockets.length).toBe(socketsBeforeReconnect + 1);
        // Context loss falls back to the text path; the committed projection is unchanged.
        const heldBefore = await held();
        const released = () =>
          page.evaluate(() => {
            const parent = document.querySelector(".rw-canvas");
            for (const type of ["pointerdown", "pointerover"])
              parent.dispatchEvent(new PointerEvent(type, { bubbles: true }));
            globalThis.dispatchEvent(new Event("scroll"));
            return [
              globalThis.hallAdapter.atlasTextures.length > 0,
              parent.contains(globalThis.hallCanvas),
              globalThis.hallBoundsReads > 0,
            ];
          });
        await page.evaluate(() => {
          const adapter = globalThis.hallAdapter;
          globalThis.hallCanvas = adapter.renderer.domElement;
          globalThis.hallBoundsReads = 0;
          const update = adapter.refreshBounds.bind(adapter);
          adapter.refreshBounds = () => {
            globalThis.hallBoundsReads += 1;
            update();
          };
        });
        // Before the loss the atlas is loaded, the canvas attached and its listeners live.
        expect(await released()).toEqual([true, true, true]);
        await page.evaluate(() => {
          globalThis.hallBoundsReads = 0;
          const adapter = globalThis.hallAdapter;
          if (adapter.backend === "webgpu") {
            // Fake-only device-loss notification: device.destroy() is intentionally ignored by Three.
            adapter.renderer.onDeviceLost({
              api: "WebGPU",
              message: "injected device loss",
              reason: "unknown",
              originalEvent: null,
            });
          } else {
            adapter.renderer.getContext().getExtension("WEBGL_lose_context").loseContext();
          }
        });
        await page
          .getByText("Canvas unavailable. The complete scene is available below.", { exact: true })
          .waitFor();
        await expect.poll(() => page.locator("canvas").count()).toBe(0);
        expect([
          await held(),
          await page.evaluate(() => globalThis.hallSession.getSnapshot().status),
          // Released: the atlas texture is gone, the canvas is detached and the parent's and
          // window's bounds listeners no longer fire.
          await released(),
        ]).toEqual([heldBefore, "ready", [false, false, false]]);
        // The shell reports the text path it shows: arrival status, its announcement and the
        // latest accessibility mode.
        const heldRevision = JSON.parse(heldBefore).scene.revision;
        const reportedMode = () =>
          page.evaluate(() => [
            document.querySelector("#rw-arrival-status").textContent,
            [...document.querySelectorAll('[role="status"]')]
              .map(({ textContent }) => textContent)
              .find((text) => text.startsWith("World arrival:")),
            globalThis.hallMeasurements
              .points()
              .filter(
                ({ name, category }) =>
                  name === "accessibility_mode" && category !== "reduced_motion",
              )
              .at(-1)?.category,
          ]);
        const textMode = (reason) => [
          `Arrival: text scene ready at revision ${heldRevision}; ${reason} unavailable.`,
          `World arrival: text scene ready at revision ${heldRevision}; ${reason} unavailable.`,
          "text",
        ];
        await expect.poll(reportedMode).toEqual(textMode("renderer"));
        // A4: a retry whose presentation fails stays on the text path.
        const socketsBeforeRebuild = sockets.length;
        await page.evaluate(() => {
          globalThis.hallFailPresent = true;
          globalThis.hallRendererPresentInvoked = false;
        });
        await page.getByRole("button", { name: "Retry canvas", exact: true }).click();
        await expect
          .poll(() => page.evaluate(() => globalThis.hallRendererPresentInvoked))
          .toBe(true);
        await page
          .getByText("Canvas unavailable. The complete scene is available below.", { exact: true })
          .waitFor();
        await expect.poll(reportedMode).toEqual(textMode("assets"));
        expect(await page.locator("canvas").count()).toBe(0);
        // A4: retry rebuilds the canvas from the retained reducer projection, without another socket.
        // The shell reports the canvas again.
        await page.evaluate(() => {
          globalThis.hallFailPresent = false;
          globalThis.hallDrawnRevision = undefined;
        });
        await page.getByRole("button", { name: "Retry canvas", exact: true }).click();
        await expect.poll(() => page.locator("canvas").count()).toBe(1);
        await expect
          .poll(() => page.evaluate(() => globalThis.hallDrawnRevision))
          .toBe(heldRevision);
        await expect
          .poll(reportedMode)
          .toEqual([
            `Arrival: scene ready at revision ${heldRevision}.`,
            `World arrival: scene ready at revision ${heldRevision}.`,
            "canvas",
          ]);
        expect([
          await held(),
          sockets.length,
          await page.evaluate(
            () => globalThis.hallAdapter.renderer.domElement === globalThis.hallCanvas,
          ),
        ]).toEqual([heldBefore, socketsBeforeRebuild, false]);
        if (core) {
          // S5: pause, resume and speed changes are transitions in the browser HUD.
          const clock = page.getByRole("region", { name: "World clock", exact: true });
          for (const [type, payload, state, speed] of [
            ["ResumeWorld", { schemaVersion: 1 }, "Running", "Speed ×1"],
            [
              "SetClockPolicy",
              {
                schemaVersion: 1,
                simulationMillisecondsPerWallMillisecond: 2,
                catchUpCapMs: 1000000000n,
              },
              "Running",
              "Speed ×2",
            ],
            ["PauseWorld", { schemaVersion: 1 }, "Paused", "Speed ×2"],
            [
              "SetClockPolicy",
              {
                schemaVersion: 1,
                simulationMillisecondsPerWallMillisecond: 1,
                catchUpCapMs: 1000000000n,
              },
              "Paused",
              "Speed ×1",
            ],
          ]) {
            await commit({
              ...resume,
              commandId: `browser-clock-${state}-${speed}`,
              type,
              payload,
            });
            await commit({ ...weather, commandId: `browser-clock-notify-${state}-${speed}` });
            await clock.getByText(state, { exact: true }).waitFor();
            await clock.getByText(speed, { exact: true }).waitFor();
          }
          // A5: browser error-boundary handling leaves exact PostgreSQL world facts unchanged.
          const errorFacts = () =>
            truth(
              "SELECT jsonb_agg(to_jsonb(state) ORDER BY partition_id)::text FROM clockgrove.partition_states state",
            );
          const beforeError = [await errorFacts(), await commands()];
          // §16 React error boundary: a throwing hall component leaves a focused, announced error
          // screen, not a blank page, recorded only as client_errors:shell; Reload recovers.
          const failingEntity = scene
            .getByRole("listitem")
            .getByRole("button", { pressed: false })
            .first();
          await failingEntity.evaluate((button) => {
            button.addEventListener(
              "click",
              () => {
                globalThis.hallThrowRender = true;
              },
              { capture: true, once: true },
            );
          });
          await failingEntity.click();
          const stopped = page.getByRole("region", { name: "Fixture World stopped" });
          await stopped.waitFor();
          expect([
            await stopped.getByRole("alert").textContent(),
            await stopped.evaluate((section) => section === document.activeElement),
            await scene.count(),
            await page.evaluate(
              () =>
                globalThis.hallMeasurements
                  .points()
                  .filter(({ name, category }) => `${name}:${category}` === "client_errors:shell")
                  .length,
            ),
          ]).toEqual([
            "The view stopped after an error. The world is unchanged. Reload to observe it again.",
            true,
            0,
            1,
          ]);
          expect([await errorFacts(), await commands()]).toEqual(beforeError);
          // Reload starts a fresh client: the shell's sign-in is back, with the world route kept.
          await stopped.getByRole("button", { name: "Reload", exact: true }).click();
          await page.getByLabel("Local session credential").waitFor();
          expect(new URL(page.url()).pathname).toBe(routeOf(auth.scope));
          // S11: a snapshot of a newer scene protocol version on the live socket is final at once:
          // no scene or canvas remains, and the focused screen offers only Refresh, which reloads the
          // current deployment at the same route.
          await page.getByLabel("Local session credential").fill("hall-inspect");
          await page.getByRole("button", { name: "Sign in", exact: true }).click();
          await scene.getByRole("heading", { name: auth.scope.worldId, exact: true }).waitFor();
          await expect
            .poll(() => page.evaluate(() => globalThis.hallBoots.some(([boot]) => boot.terminal)))
            .toBe(true);
          await page.evaluate(
            (message) =>
              globalThis.hallSession.observation.socket.onmessage({
                data: JSON.stringify({ ...message, protocolVersion: 3 }),
              }),
            received.findLast((message) => message.type === "snapshot"),
          );
          const unsupported = page.getByRole("region", {
            name: "Unsupported scene protocol version",
            exact: true,
          });
          await unsupported.waitFor();
          expect([
            await scene.count(),
            await page.locator("canvas").count(),
            await unsupported.getByRole("alert").textContent(),
            await unsupported.getByRole("button").allTextContents(),
            await unsupported.evaluate((screen) => screen === document.activeElement),
          ]).toEqual([
            0,
            0,
            "The world's scene protocol version is newer than this client supports, so no scene is shown. Refresh to load the current deployment.",
            ["Refresh"],
            true,
          ]);
          const beforeRefresh = navigations;
          await unsupported.getByRole("button", { name: "Refresh", exact: true }).click();
          await page.getByLabel("Local session credential").waitFor();
          expect([navigations - beforeRefresh, new URL(page.url()).pathname]).toEqual([
            1,
            routeOf(auth.scope),
          ]);
        }
      } finally {
        try {
          await browser?.close();
        } finally {
          await server.close();
        }
      }
    });
  });
};
it.each(BACKENDS)(
  "observes native authorized socket updates and recovery in Chromium (%s)",
  observeHall,
  180_000,
);
