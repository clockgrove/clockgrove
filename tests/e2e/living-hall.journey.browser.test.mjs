import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { expect, it } from "vitest";
import { FakeConversationAdapter } from "../../apps/runtime/src/channel-adapters.ts";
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
  testWorld,
  truthOf,
  withClient,
} from "../../apps/runtime/test/world-fixture.ts";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "../../apps/runtime/test/world-owner/native-harness.ts";
import { createServer } from "../../apps/web/node_modules/vite/dist/node/index.js";
import { decodeCanonicalNode, executeWorldCommand } from "../../packages/application/src/index.ts";
import {
  decodeEntitySelection,
  decodeFlashback,
  decodeLivingScene,
  decodeRecordedWhy,
  decodeWorldBootState,
  decodeWorldDirectory,
  SCENE_CREDENTIAL_PREFIX,
  SCENE_PROTOCOL,
} from "../../packages/contracts/src/index.ts";
import { executeWorldKernel } from "../../packages/kernel/src/index.ts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
} from "../../packages/persistence/src/index.ts";
import { decodeResource } from "../../packages/world-pack-sdk/src/index.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
process.env.CLOCKGROVE_WORLD_SHELL = path.join(root, "worlds/fixture/reference/shell.json");
const require = createRequire(import.meta.url);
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
// While a step names a version field in hallSkew, each received snapshot carries version 3.
globalThis.hallSkewed = (data) => {
  const message = JSON.parse(data);
  if (message.type !== "snapshot") return data;
  (globalThis.hallSkew === "protocolVersion" ? message : message.payload.compatibility)[globalThis.hallSkew] = 3;
  return JSON.stringify(message);
};
globalThis.WebSocket = class extends globalThis.WebSocket {
  constructor(...args) {
    super(...args);
    hallSockets.push(this);
  }
  addEventListener(type, listener, options) {
    super.addEventListener(
      type,
      type === "message"
        ? (event) => {
            if (globalThis.hallDropSnapshot && JSON.parse(event.data).type === "snapshot") {
              globalThis.hallDropSnapshot = false;
              this.close();
              return;
            }
            const deliver = () => listener(globalThis.hallSkew ? { data: globalThis.hallSkewed(event.data) } : event);
            if (globalThis.hallHoldSnapshot && JSON.parse(event.data).type === "snapshot") globalThis.hallReleaseSnapshot = deliver;
            else deliver();
          }
        : listener,
      options,
    );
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
// Issue 273: the flashback's picture-in-picture is a second adapter, told apart by its tier ceiling;
// it is kept as hallPipAdapter and never replaces the live canvas's handle or revisions.
const hallLive = (adapter) => adapter.limits?.tierCeiling === undefined;
ThreeWorldSceneAdapter.prototype.draw = function (...args) {
  originalDraw.apply(this, args);
  if (!hallLive(this)) {
    if (this.scene && this.projection) globalThis.hallPipDrawnRevision = String(this.projection.revision);
    return;
  }
  if (this.scene && this.projection) globalThis.hallDrawnRevision = String(this.projection.revision);
};
// Issue 273: the PiP's drawn frames are counted, so a still PiP is proved to draw nothing.
const { renderFrame: originalRenderFrame } = ThreeWorldSceneAdapter.prototype;
ThreeWorldSceneAdapter.prototype.renderFrame = function (...args) {
  if (!hallLive(this)) globalThis.hallPipRenders = (globalThis.hallPipRenders ?? 0) + 1;
  return originalRenderFrame.apply(this, args);
};
globalThis.hallRendererHookRegistered = true;
globalThis.hallRendererPresentInvoked = false;
ThreeWorldSceneAdapter.prototype.loadSnapshot = function (...args) {
  if (!hallLive(this)) {
    globalThis.hallPipAdapter = this;
    return originalPresent.apply(this, args);
  }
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
          // The journey measured 106 s against the former 120 s deadline; with issue 816's navigation
          // scenario it measured 140 s alone on the Pendulum host (2026-11-05), so 210 s keeps the same
          // margin; issue 19's Keeper turns (a refusal and a commit, each a model turn plus a reload)
          // exceeded that, so 330 s stays within the test's 360 s timeout.
          timeoutMs: 330_000,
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
      let activeAuthentication = auth;
      let worker = new RuntimeWorker(activeAuthentication.authenticator, bindings, observerLogger);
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
        const publicState = () =>
          page.evaluate(() => {
            const session = globalThis.hallSession;
            const selection = session.getSelectionSnapshot();
            const why = session.getWhySnapshot();
            return [
              session.queries.getQueryData(["living-scene", "projection"])?.scene,
              selection.objectId,
              selection.value,
              why.commandId,
              why.value,
            ];
          });
        const emptyDetails = [undefined, undefined, undefined, undefined];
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
        // Expected selector labels come from PostgreSQL memberships, in byte order.
        const observableLabels = async () => [
          "Choose a world",
          ...(
            await truth(`SELECT string_agg(world_id || ' / ' || space_id, '|' ORDER BY tenant_id COLLATE "C",
            world_id COLLATE "C", timeline_id COLLATE "C", space_id COLLATE "C") FROM clockgrove.world_memberships
            WHERE principal_id='principal-runtime' AND revoked_at IS NULL AND 'runtime:world-observe'=ANY(grants)`)
          ).split("|"),
        ];
        const arrival = await browser.newPage();
        let arrivalSockets = 0;
        arrival.on("websocket", (socket) => {
          if (new URL(socket.url()).pathname === "/v1/projection") arrivalSockets += 1;
        });
        const absentRoute = routeOf({ ...auth.scope, worldId: "world-absent" });
        await arrival.goto(`${origin}${absentRoute}`);
        await arrival.getByRole("heading", { name: "Fixture World", level: 1 }).waitFor();
        expect(await arrival.title()).toBe("Fixture World");
        await arrival.addScriptTag({
          content: await readFile(require.resolve("axe-core/axe.min.js"), "utf8"),
        });
        expect((await arrival.evaluate(() => globalThis.axe.run())).violations).toEqual([]);
        const directoryResponse = (status) =>
          arrival.waitForResponse(
            (response) =>
              response.url() === `${origin}/v1/runtime/world-directory` &&
              response.status() === status,
          );
        const refusedSignIn = directoryResponse(401);
        await arrival.getByLabel("Local session credential").fill("invalid");
        await arrival.getByRole("button", { name: "Sign in", exact: true }).click();
        expect(await (await refusedSignIn).json()).toEqual({ error: "authentication_refused" });
        await arrival.getByRole("alert").getByText("Sign-in refused.", { exact: true }).waitFor();
        expect(await arrival.getByLabel("World", { exact: true }).count()).toBe(0);
        const listed = directoryResponse(200);
        await arrival.getByLabel("Local session credential").fill("hall-inspect");
        await arrival.getByRole("button", { name: "Sign in", exact: true }).click();
        const directory = decodeWorldDirectory(await (await listed).json());
        expect((await listed).request().headers().authorization).toBe("Bearer hall-inspect");
        expect(JSON.parse((await listed).request().postData())).toEqual({ version: 1 });
        await arrival
          .getByRole("alert")
          .getByText("World not available.", { exact: true })
          .waitFor();
        const observable = await observableLabels();
        expect([
          "Choose a world",
          ...directory.entries.map((entry) => `${entry.worldLabel} / ${entry.spaceLabel}`),
        ]).toEqual(observable);
        expect(
          await arrival.getByLabel("World", { exact: true }).locator("option").allTextContents(),
        ).toEqual(observable);
        // The credential reaches no URL, cookie or web storage; an unlisted route opens no scene.
        expect([
          arrival.url(),
          await arrival.context().cookies(),
          await arrival.evaluate(() => [
            document.cookie,
            localStorage.length,
            sessionStorage.length,
          ]),
          await arrival.getByRole("region", { name: "Living scene" }).count(),
          await arrival.locator("canvas, img").count(),
          arrivalSockets,
        ]).toEqual([`${origin}${absentRoute}`, [], ["", 0, 0], 0, 0, 0]);
        // With no world route boot holds route_resolving until a scope is chosen; a renderer that
        // fails to load after snapshot_ready ends at text_ready with the semantic scene usable.
        const arrivalScene = decodeLivingScene(
          (await native.request("/v1/runtime/scene", { version: 1, ...auth.scope }, "hall-inspect"))
            .body,
        );
        const arrived = routeOf(auth.scope);
        await arrival.route(
          (url) => url.pathname === "/src/renderer.ts",
          (route) => route.abort(),
        );
        await arrival.goto(`${origin}/`);
        await arrival.getByLabel("Local session credential").fill("hall-inspect");
        await arrival.getByRole("button", { name: "Sign in", exact: true }).click();
        await arrival.getByText("Choose a world from the selector.", { exact: true }).waitFor();
        expect([
          await bootsOf(arrival),
          (await arrival.getByRole("status").allTextContents()).map((text) =>
            text.replace(/^World arrival:/u, "Arrival:"),
          ),
        ]).toEqual([
          [["route_resolving", "/", null, null, null, 0]],
          ["Scene: signed out. ", "Arrival: resolving world route /."],
        ]);
        // Every arrival mutation shows only the boot announcement as progress.
        await arrival.evaluate(() => {
          globalThis.hallAnnounced = [];
          new MutationObserver(() => {
            // The Places navigation notice is a status of its own, not arrival progress.
            const statuses = [
              ...document.querySelectorAll('[role="status"]:not(nav[aria-label="Places"] *)'),
            ].map((status) => status.textContent.replace(/^World arrival:/u, "Arrival:"));
            const busy = document.querySelectorAll(
              'progress, [role="progressbar"], [aria-busy="true"]',
            ).length;
            globalThis.hallAnnounced.push([
              busy > 0 || statuses.length !== 2 || statuses[0].includes("connecting"),
              statuses[1],
            ]);
          }).observe(document.body, { subtree: true, childList: true, characterData: true });
        });
        await arrival
          .getByLabel("World", { exact: true })
          .selectOption({ label: `${auth.scope.worldId} / ${auth.scope.spaceId}` });
        const textScene = arrival.getByRole("region", { name: "Living scene" });
        await textScene
          .getByText("Canvas unavailable. The complete scene is available below.", { exact: true })
          .waitFor();
        const textReady = `Arrival: text scene ready at revision ${arrivalScene.revision}; renderer unavailable.`;
        const announced = await arrival.evaluate(() => globalThis.hallAnnounced);
        expect([
          await bootsOf(arrival),
          announced.filter(([independent]) => independent),
          announced.at(-1)[1],
          (await arrival.getByRole("status").allTextContents())[1].replace(
            /^World arrival:/u,
            "Arrival:",
          ),
          await textScene.getByRole("listitem").getByRole("button").allTextContents(),
          await arrival.locator("canvas").count(),
          arrivalSockets,
        ]).toEqual([
          progression(arrived, arrivalScene.revision, 0, [
            ["text_ready", arrived, arrivalScene.revision, "renderer_unavailable", null, 1],
          ]),
          [],
          textReady,
          textReady,
          pickOrdered(arrivalScene).map((entity) => entity.presentation.label),
          0,
          1,
        ]);
        await textScene.getByRole("listitem").getByRole("button").first().press("Enter");
        await arrival
          .getByRole("region", { name: "Selected entity", exact: true })
          .getByText(
            `Selected entity at canonical revision ${arrivalScene.revision}, canonical time ${arrivalScene.simulationTime}.`,
          )
          .waitFor();
        await arrival.close();
        await expect.poll(() => attachments(auth.scope)).toEqual([]);
        await page.goto(`${origin}${routeOf(auth.scope)}`);
        await page.getByRole("heading", { name: "Fixture World", level: 1 }).waitFor();
        const visualText = () =>
          page.evaluate(() => {
            return (
              globalThis.hallAdapter?.scene.children
                .filter((child) => typeof child.userData.text === "string")
                .map((child) => child.userData.text) ?? []
            );
          });
        // Named emphasis the renderer draws: ellipses as x, y, width, height, line width; the hover
        // label as text, x, y. The pill is measured against the selection label it holds: its centre
        // x, its bottom edge, its width and height less the label's (the padding), its line width,
        // fill colour and alpha, whether its corners are fully round, and whether it draws above the
        // rings and below the label. The selection label is its text and its offset from the pill's
        // centre.
        const emphasis = () =>
          page.evaluate(() => {
            const drawn = {};
            const children = globalThis.hallAdapter?.scene.children ?? [];
            const named = (name) => children.find((child) => child.name === name);
            const [pill, label, ring] = [
              named("selection-pill"),
              named("selection-label"),
              named("selection-ring"),
            ];
            for (const child of children) {
              if (!/^(?:selection-|hover-|focus-affordance$)/u.test(child.name)) continue;
              const { position, userData: data } = child;
              (drawn[child.name] ??= []).push(
                child === label
                  ? [data.text, position.x - pill.position.x, -position.y + pill.position.y]
                  : child === pill
                    ? [
                        position.x,
                        -position.y + data.height / 2,
                        data.width - label.userData.width,
                        data.height - label.userData.height,
                        data.lineWidth,
                        data.fillColor,
                        data.fillAlpha,
                        data.isRounded && data.radius === data.height / 2,
                        ring.renderOrder < child.renderOrder &&
                          child.renderOrder < label.renderOrder,
                      ]
                    : typeof data.text === "string"
                      ? [data.text, position.x - data.width / 2, -position.y - data.height / 2]
                      : [position.x, -position.y, data.width, data.height, data.lineWidth],
              );
            }
            return drawn;
          });
        await page.getByLabel("Local session credential").fill("hall-inspect");
        const sockets = [];
        const received = [];
        // The world-status answers the browser received, newest last. A Refresh reload can discard a
        // response before its body is read; that read settles undefined instead of failing the run.
        const statuses = [];
        page.on("response", (response) => {
          if (response.url().endsWith("/v1/runtime/world-status") && response.ok())
            statuses.push(response.json().catch(() => undefined));
        });
        const lastStatus = async () => (await Promise.all(statuses)).filter(Boolean).at(-1);
        const sent = [];
        page.on("websocket", (socket) => {
          // A Refresh reload also opens Vite's HMR socket; only scene sockets are observed.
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
        const first = decodeLivingScene(
          (await native.request("/v1/runtime/scene", { version: 1, ...auth.scope }, "hall-inspect"))
            .body,
        );
        const firstEntity = first.entities[0];
        if (firstEntity === undefined) throw new Error("hall fixture has no public entity");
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
        expect([
          await bootsOf(page),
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
        expect(Object.keys(first).sort()).toEqual([
          "entities",
          "frames",
          "privacyClass",
          "revision",
          "simulationTime",
          "spaceId",
          "tenantId",
          "timelineId",
          "version",
          "weather",
          "worldId",
        ]);
        for (const entity of first.entities)
          expect(Object.keys(entity).sort()).toEqual([
            "archetypeId",
            "objectId",
            "pose",
            "presentation",
          ]);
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
        // Only emphasized entities are labelled; the React HUD alone shows revision, time and rain.
        const labels = first.entities.map((entity) => entity.presentation.label);
        await expect.poll(visualText).toEqual([]);
        const panel = page.getByRole("region", { name: "Selected entity", exact: true });
        const values = panel.locator("dd");
        const actionRows = panel.locator("li");
        const earlierButton = panel.getByRole("button", {
          name: "Earlier authorized actions",
          exact: true,
        });
        const waterButton = scene.getByRole("button", { name: "fixture.water-bowl", exact: true });
        const { promise: selectionGate, resolve: releaseSelection } = Promise.withResolvers();
        await page.route("**/v1/runtime/entity", async (route) => {
          await selectionGate;
          await route.continue();
        });
        const worldPoint = (objectId) => isoPoint(first, objectId);
        const canvasPoint = async (objectId) => {
          const [{ x, y }, [cx, cy]] = [worldPoint(objectId), isoCentre(first)];
          const { width, height } = await page.locator("canvas").boundingBox();
          const scale = Math.min(width / 640, height / 400);
          return { x: (x - cx) * scale + width / 2, y: (y - cy) * scale + height / 2 };
        };
        const pickedEntity = first.entities.find(
          (entity) => entity.objectId === "fixture.water-bowl",
        );
        const pointerPosition = await canvasPoint("fixture.water-bowl");
        const water = worldPoint("fixture.water-bowl");
        // Only the selected entity gets a glowing sage ring at its feet and its name centred in a dark
        // pill (10 px side and 4 px top and bottom padding) whose bottom edge sits 6 px above its
        // sprite: a bound sprite's reviewed anchor height (worlds/fixture/assets/reviewed), a placeholder's feet.
        const { animations: strips } = JSON.parse(
          await readFile(
            path.join(root, "worlds/fixture/assets/reviewed/fixture-world.animations.json"),
            "utf8",
          ),
        );
        const companionHeight = strips.find((strip) => strip.assetId === "companion").anchor.y;
        const ringed = ({ x, y }, label, height = 0) => ({
          "selection-glow": [
            [x, y, 48, 24, 10],
            [x, y, 40, 20, 6],
          ],
          "selection-ring": [[x, y, 32, 16, 3]],
          "selection-pill": [[x, y - height - 6, 20, 8, 1, 0x1e2116, 0.92, true, true]],
          "selection-label": [[label, 0, 0]],
        });
        const pointerResponse = page.waitForResponse(
          (response) => response.url().endsWith("/v1/runtime/entity") && response.status() === 200,
        );
        try {
          await page.locator("canvas").click({ position: pointerPosition });
          await panel.getByText("Loading selected entity.", { exact: true }).waitFor();
          expect(await panel.getAttribute("aria-busy")).toBe("true");
        } finally {
          releaseSelection();
        }
        const picked = decodeEntitySelection(await (await pointerResponse).json());
        expect([
          picked.objectId,
          picked.revision,
          picked.simulationTime,
          picked.derived.simulationTime,
          picked.derived.canonical,
        ]).toEqual(["fixture.water-bowl", "0", "8640000000", "8640000100", false]);
        expect(picked.entity).toEqual(pickedEntity);
        expect(picked.physical.resource).toEqual({ kind: "water", quantity: 0 });
        expect([
          picked.physical.needs,
          picked.physical.wellbeing,
          picked.physical.plant,
          picked.derived.needs,
          picked.derived.wellbeing,
          picked.derived.plant,
        ]).toEqual([null, null, null, null, null, null]);
        await panel
          .getByRole("heading", { name: "Selected entity: fixture.water-bowl", exact: true })
          .waitFor();
        await panel
          .getByText(
            `Identity: fixture.water-bowl; archetype: ${pickedEntity.archetypeId}; frame: ${pickedEntity.pose.frameId} version ${pickedEntity.pose.frameVersion}; position: ${pickedEntity.pose.coordinates.join(", ")}`,
            { exact: true },
          )
          .waitFor();
        await panel.getByText("Canonical revision: 0", { exact: true }).waitFor();
        await panel.getByText("Canonical time: 8640000000", { exact: true }).waitFor();
        await panel
          .getByRole("heading", {
            name: "Derived current-time values (non-canonical)",
            exact: true,
          })
          .waitFor();
        await panel.getByText("Earned simulation time: 8640000100", { exact: true }).waitFor();
        expect(await values.allTextContents()).toEqual([
          "Not applicable",
          "Not applicable",
          "Not applicable",
          "water; quantity 0",
          "Not applicable",
          "None",
          "None",
          "Not applicable",
          "Not applicable",
          "Not applicable",
          "Not applicable",
        ]);
        await panel.getByText("No authorized actions in this page.", { exact: true }).waitFor();
        expect(await earlierButton.count()).toBe(0);
        // One card from the server's summary: its §10 disclosure, a disabled Influence that says
        // why, and no Talk, which a water bowl lacks.
        const card = page.getByRole("region", { name: "Interactions", exact: true });
        await card.getByText("Deterministic/reactive object", { exact: true }).waitFor();
        expect([
          await card.getByRole("button", { name: "Influence", exact: true }).isDisabled(),
          await card.getByRole("button", { name: "Talk", exact: true }).count(),
        ]).toEqual([true, 0]);
        await card
          .getByText("Your world membership does not allow influencing the world.")
          .waitFor();
        await page.unroute("**/v1/runtime/entity");
        // The pointer still rests on the picked sprite: a 1 px hover ring, lighter than the selection.
        await expect.poll(emphasis).toEqual({
          ...ringed(water, "fixture.water-bowl"),
          "hover-affordance": [[water.x, water.y, 24, 12, 1]],
        });
        await page.locator("canvas").hover({ position: { x: 5, y: 5 } });
        await expect.poll(emphasis).toEqual(ringed(water, "fixture.water-bowl"));
        const pointerText = await panel.textContent();
        // Use the preceding semantic button, then the browser's normal Tab/Enter route.
        await scene.getByRole("button", { name: "fixture.cedar", exact: true }).click();
        await expect
          .poll(async () => (await values.allTextContents()).slice(0, 3))
          .toEqual([
            "Not applicable",
            "Not applicable",
            "Wetness 0; growing milliseconds 0; wetness remainder 0; stage 0; integrated at 8640000000",
          ]);
        await expect
          .poll(async () => (await values.allTextContents()).slice(-3))
          .toEqual([
            "Not applicable",
            "Not applicable",
            "Wetness 0; growing milliseconds 0; wetness remainder 0",
          ]);
        await scene.getByRole("button", { name: "fixture.companion", exact: true }).click();
        await expect
          .poll(async () => (await values.allTextContents()).slice(0, 3))
          .toEqual([
            "Hunger 3000; wetness 0; integrated at 8640000000; hunger remainder 0; wetness remainder 0",
            "Thirst 0; health 10000; thirst remainder 0; health remainder 0; comfort comfortable; integrated at 8640000000",
            "Not applicable",
          ]);
        await expect
          .poll(async () => (await values.allTextContents()).slice(-3))
          .toEqual([
            "Hunger 3000; wetness 0; integrated at 8640000100; hunger remainder 80000; wetness remainder 0",
            "Thirst 0; health 10000; thirst remainder 10000; health remainder 0",
            "Not applicable",
          ]);
        // The rail names Companion with her birth-fixture state and location, and collapsing it and
        // reopening it leaves her selected and ringed.
        const companion = world.birth.state.entities.find(
          (entity) => entity.objectId === "fixture.companion",
        );
        const railFacts = [
          "fixture.companion",
          `Lifecycle ${companion?.lifecycle?.status ?? "not applicable"}; action ${companion?.selectedAction?.kind ?? "none"}`,
          companion?.locationId ?? "None",
        ];
        const rail = page.getByRole("region", { name: "Entity rail", exact: true });
        const railText = () => rail.locator(":scope > dl > dd").allTextContents();
        const companionSelected = () =>
          scene
            .getByRole("button", { name: "fixture.companion", exact: true })
            .getAttribute("aria-pressed");
        await expect.poll(railText).toEqual(railFacts);
        await rail.getByRole("button", { name: "Collapse entity rail", exact: true }).click();
        expect([await railText(), await panel.count(), await companionSelected()]).toEqual([
          [],
          0,
          "true",
        ]);
        await expect
          .poll(emphasis)
          .toEqual(ringed(worldPoint("fixture.companion"), "fixture.companion", companionHeight));
        await rail.getByRole("button", { name: "Open entity rail", exact: true }).click();
        await expect.poll(railText).toEqual(railFacts);
        expect(await companionSelected()).toBe("true");
        await scene
          .getByRole("button")
          .nth(
            pickOrdered(first).findIndex(({ objectId }) => objectId === "fixture.water-bowl") - 1,
          )
          .focus();
        await page.keyboard.press("Tab");
        expect(await waterButton.evaluate((button) => button === document.activeElement)).toBe(
          true,
        );
        // Keyboard focus draws its own thin outer ring on the focused entity, apart from the selection.
        await expect.poll(emphasis).toEqual({
          ...ringed(worldPoint("fixture.companion"), "fixture.companion", companionHeight),
          "focus-affordance": [[water.x, water.y, 40, 20, 1]],
        });
        await page.keyboard.press("Enter");
        await expect.poll(() => panel.textContent()).toBe(pointerText);
        const identity = scene.getByRole("button").first();
        await identity.focus();
        await page.keyboard.press("Enter");
        expect(await identity.getAttribute("aria-pressed")).toBe("true");
        expect(await identity.textContent()).toBe(pickOrdered(first)[0]?.objectId);
        // Hide canvas to exercise the equivalent semantic controls independently of rendering.
        await page.locator("canvas").evaluate((canvas) => {
          canvas.style.display = "none";
        });
        await identity.focus();
        await page.keyboard.press("Enter");
        expect(await identity.getAttribute("aria-pressed")).toBe("true");
        await page.locator("canvas").evaluate((canvas) => {
          canvas.style.display = "";
        });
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
        const ordinary = {
          ...advanceCommand(world, "command-hall-ordinary", 0n, null),
          type: "world.weather.set",
          payload: { schemaVersion: 2, rainIntensity: 6000 },
        };
        await commit(ordinary);
        const [ordinaryRevision, ordinaryTime] = (await durable()).split("|");
        expect(ordinaryRevision).toBe((BigInt(first.revision) + 1n).toString());
        expect(ordinaryTime).toBe(first.simulationTime);
        await scene.getByText(`Canonical revision: ${ordinaryRevision}`, { exact: true }).waitFor();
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
        // Only the selected entity (the first in pick order) is labelled; no canvas hover remains.
        const selectedFirst = pickOrdered(first)[0];
        expect(await visualText()).toEqual(selectedFirst ? [selectedFirst.presentation.label] : []);
        expect(navigations).toBe(1);
        // A real transport interruption retires the old owner, then resumes the acknowledged state.
        const initialSocketCount = sockets.length;
        await page.evaluate(() => globalThis.hallCurrentSocket.close());
        await expect.poll(() => sockets.length).toBe(initialSocketCount + 1);
        await expect
          .poll(async () =>
            (await attachments(auth.scope)).map((attachment) => attachment.acknowledgedRevision),
          )
          .toEqual([ordinaryRevision]);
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
        expect(BigInt(revision) > BigInt(first.revision) + 1n).toBe(true);
        expect(BigInt(revision) > BigInt(ordinaryRevision) + 1n).toBe(true);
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
        // The visible observation and arrival agree with the committed scene.
        await expect
          .poll(() => page.locator("#rw-observation-status").textContent())
          .toContain(
            `Observing revision ${revision}. Canonical time ${simulationTime}. Rain intensity 9000.`,
          );
        expect(await page.locator("#rw-observation-status").textContent()).toContain(
          firstEntity.objectId,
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
        // The feed lists PostgreSQL's public material events, newest first, at their world time.
        const feed = page.getByRole("region", { name: "Event feed", exact: true });
        const materialTimes = (
          await truth(`SELECT string_agg(simulation_time::text, '|' ORDER BY partition_sequence DESC)
            FROM clockgrove.events WHERE partition_id = '${partitionId}' AND privacy_class = 'public_scene'
            AND event_type IN ('weather.changed','weather.transitioned','environment.phase-changed','routine.selected',
            'needs.threshold-crossed','exposure.threshold-crossed','health.threshold-crossed','growth.stage-changed',
            'movement.portal-crossed','movement.completed','portal.opened','portal.closed','resource.offered',
            'resource.consumed','resource.transferred','resource.spoiled','lifecycle.born','lifecycle.died',
            'lifecycle.conceived','lifecycle.stage-changed','object.created')`)
        ).split("|");
        await expect
          .poll(() => feed.locator("time").allTextContents())
          .toEqual(materialTimes.map(face));
        // Each row is a round icon named for its category, or the actor's portrait named for the
        // actor, the sentence the world-status read generated from the event, and the world time.
        const iconNames = {
          weather: "Weather",
          growth: "Ecology",
          resource: "Ecology",
          wellbeing: "Wellbeing",
          portal: "Portal",
        };
        expect(
          await feed
            .locator("button.rw-feed-item")
            .evaluateAll((rows) =>
              rows.map((row) =>
                ["[role=img]", ".rw-feed-text", "time"].map((part, index) =>
                  index === 0
                    ? row.querySelector(part).getAttribute("aria-label")
                    : row.querySelector(part).textContent,
                ),
              ),
            ),
        ).toEqual(
          (await lastStatus()).feed.map((item) => [
            iconNames[item.category] ?? item.objectId,
            item.text,
            face(item.simTimeMs),
          ]),
        );
        // Choosing an entity's event from the keyboard selects it in the scene and the rail, rings
        // and names it on the canvas, and opens the event's Recorded Why; closing it refocuses the row.
        // The runtime labels each entity by its object id.
        const feedItems = (await lastStatus()).feed;
        const entityRow = feedItems.findIndex((item) =>
          first.entities.some((entity) => entity.objectId === item.objectId),
        );
        const feedEntity = feed.locator("button.rw-feed-item").nth(entityRow);
        const feedLabel = feedItems[entityRow].objectId;
        const feedEvent = feedItems[entityRow].sourceEventIds[0];
        await feedEntity.press("Enter");
        expect(
          await scene
            .getByRole("button", { name: feedLabel, exact: true })
            .getAttribute("aria-pressed"),
        ).toBe("true");
        await expect
          .poll(() =>
            page
              .getByRole("region", { name: "Entity rail" })
              .locator(":scope > dl > dd")
              .first()
              .textContent(),
          )
          .toBe(feedLabel);
        await expect
          .poll(async () => {
            const drawn = await emphasis();
            return ["selection-ring", "selection-pill", "selection-label"].map(
              (name) => drawn[name]?.length,
            );
          })
          .toEqual([1, 1, 1]);
        expect((await emphasis())["selection-label"][0][0]).toBe(feedLabel);
        const rowWhy = page.getByRole("region", { name: "Recorded Why", exact: true });
        await rowWhy.getByText(`Started from event ${feedEvent}`, { exact: true }).waitFor();
        await rowWhy.getByRole("button", { name: "Close Why", exact: true }).click();
        expect(await feedEntity.evaluate((row) => row === document.activeElement)).toBe(true);
        // §4.1 hierarchy at desktop, §4.4 sheets below the breakpoint, and no axe violations.
        await page.addScriptTag({ path: require.resolve("axe-core/axe.min.js") });
        const box = async (selector) => {
          const { x, y, width, height } = await page.locator(selector).boundingBox();
          return [x, y, width, height].map(Math.round);
        };
        for (const [width, height] of [
          [1536, 864],
          [1280, 720],
          [390, 844],
        ]) {
          await page.setViewportSize({ width, height });
          // Media-query change events fire in the rendering step after a resize, before animation
          // frame callbacks: after two frames the layout panels have followed the breakpoint. The
          // window scrolls the narrow layout and the scene column scrolls the desktop frame.
          await page.evaluate(
            () =>
              new Promise((resolve) => {
                for (const scroller of [
                  document.scrollingElement,
                  ...document.querySelectorAll(".rw-main"),
                ])
                  scroller.scrollTo(0, 0);
                requestAnimationFrame(() => requestAnimationFrame(resolve));
              }),
          );
          const [hudBox, mainBox, railBox, feedBox, canvasBox] = await Promise.all(
            [".rw-hud", ".rw-main", ".rw-rail", ".rw-feed-dock", "canvas"].map(box),
          );
          const clockBox = await box(".rw-clock");
          if (width >= 1200) {
            expect([hudBox, mainBox.slice(0, 2), railBox[1], railBox[0]]).toEqual([
              [0, 0, width, 60],
              [0, 60],
              60,
              mainBox[2],
            ]);
            expect(Math.abs(railBox[2] - width / 5)).toBeLessThanOrEqual(1);
            const selector = await box("#world");
            expect([
              selector[0] >= 0 && selector[0] + selector[2] <= width,
              selector[1] >= hudBox[1],
              selector[1] + selector[3] <= hudBox[1] + hudBox[3],
              canvasBox[1] >= hudBox[3],
              canvasBox[1] + canvasBox[3] <= height,
            ]).toEqual([true, true, true, true, true]);
            const clockCenter = clockBox[0] + clockBox[2] / 2;
            expect(clockCenter > width * 0.3 && clockCenter < width * 0.7).toBe(true);
            // The feed floats at the lower left, clear of the canvas.
            expect([
              feedBox[0] < width * 0.3,
              feedBox[1] + feedBox[3],
              feedBox[0] + feedBox[2] < canvasBox[0],
            ]).toEqual([true, height - 16, true]);
            expect(await feed.locator("ol").isVisible()).toBe(true);
            // #464: each entry's Flashback sits on its card, below its time, and no word of a message
            // breaks across lines (a hyphen is a break of its own), as before the Flashback arrived.
            expect(
              await feed.locator("li:has(> .rw-feed-flashback)").evaluateAll((rows) =>
                rows.flatMap((row) => {
                  const card = row.querySelector(".rw-feed-item").getBoundingClientRect();
                  const action = row.querySelector(".rw-feed-flashback").getBoundingClientRect();
                  const inside =
                    action.left >= card.left &&
                    action.right <= card.right &&
                    action.top >= card.top &&
                    action.bottom <= card.bottom;
                  // The time and the button keep separate space: the button starts below the time.
                  const time = row.querySelector(".rw-feed-item > time").getBoundingClientRect();
                  const clear = action.top > time.bottom;
                  const broken = [];
                  const walker = document.createTreeWalker(
                    row.querySelector(".rw-feed-text"),
                    NodeFilter.SHOW_TEXT,
                  );
                  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                    for (const word of node.data.matchAll(/[^\s-]+/g)) {
                      const range = document.createRange();
                      range.setStart(node, word.index);
                      range.setEnd(node, word.index + word[0].length);
                      if (range.getClientRects().length > 1) broken.push(word[0]);
                    }
                  }
                  return inside && clear && broken.length === 0 ? [] : [{ inside, clear, broken }];
                }),
              ),
            ).toEqual([]);
          } else {
            // The rail is a bottom sheet and the feed a collapsed sheet; selection is unchanged.
            expect([
              railBox[0],
              railBox[2],
              railBox[1] + railBox[3],
              clockBox[1] + clockBox[3] <= height,
            ]).toEqual([0, width, height, true]);
            expect([
              await feed.locator("ol").isHidden(),
              await feed.getByRole("button", { name: "Open event feed" }).isVisible(),
              await page.getByRole("button", { name: "Open entity rail" }).isVisible(),
              await scene
                .getByRole("button", { name: feedLabel, exact: true })
                .getAttribute("aria-pressed"),
            ]).toEqual([true, true, true, "true"]);
            // The feed sheet sits on the collapsed rail's top edge, never over it.
            expect(feedBox[1] + feedBox[3]).toBeLessThanOrEqual(railBox[1]);
            await page.getByRole("button", { name: "Open entity rail", exact: true }).click();
            expect(
              await page
                .locator(".rw-rail")
                .evaluate((element) => getComputedStyle(element).backgroundColor),
            ).toBe("rgb(30, 33, 22)");
            await page.getByRole("button", { name: "Collapse entity rail", exact: true }).click();
            await feed.getByRole("button", { name: "Open event feed", exact: true }).click();
            expect(
              await page
                .locator(".rw-feed-dock")
                .evaluate((element) => getComputedStyle(element).backgroundColor),
            ).toBe("rgb(30, 33, 22)");
            // Issue 273: a feed entry's own Flashback control opens that event's flashback, as the
            // runtime answers it. Below the breakpoint the flashback is a sheet over the lower half
            // of the viewport: the live canvas stays in view above it, uncovered.
            const feedFlashback = feed.getByRole("button", {
              name: `Flashback feed event ${feedEvent}`,
              exact: true,
            });
            const feedShown = page.waitForResponse(
              (response) =>
                response.url().endsWith("/v1/runtime/flashback") && response.status() === 200,
            );
            await feedFlashback.click();
            const feedMoment = decodeFlashback(await (await feedShown).json());
            // Issue 457: every direct read closes its connection. Playwright's request context
            // pools keep-alive sockets with no idle timeout of its own, and Vite's server closes an
            // idle one after its keepAliveTimeout (5 s, plus Node's 1 s buffer); a read written on
            // that socket as the server closes it is reset (ECONNRESET), as on a slow runner.
            const feedDirect = await page.request.post(
              `http://127.0.0.1:${address.port}/v1/runtime/flashback`,
              {
                headers: { authorization: "Bearer hall-inspect", connection: "close" },
                data: { version: 1, ...auth.scope, eventId: feedEvent },
              },
            );
            expect(feedDirect.status(), await feedDirect.text()).toBe(200);
            expect(decodeFlashback(await feedDirect.json())).toEqual(feedMoment);
            const feedFlashbackPanel = page.getByRole("region", { name: "Flashback", exact: true });
            const feedHeading = feedFlashbackPanel.getByRole("heading", {
              name: `Flashback: event ${feedEvent}`,
              exact: true,
            });
            await feedHeading.waitFor();
            await feedFlashbackPanel.getByText("Flashback loaded.", { exact: true }).waitFor();
            expect(
              await feedHeading.evaluate((heading) => heading === document.activeElement),
            ).toBe(true);
            expect(
              await feedFlashbackPanel
                .getByRole("region", { name: "Flashback summary", exact: true })
                .getByRole("listitem")
                .allTextContents(),
            ).toEqual(
              feedMoment.summary.map(
                (line) =>
                  `${line.kind[0].toUpperCase()}${line.kind.slice(1)}: ${line.text}${line.cites.length > 0 ? ` Cites ${line.cites.join(", ")}.` : ""}`,
              ),
            );
            // The narrow layout scrolls the window to the scene; with the canvas scrolled to the
            // top, it stays in view above the sheet.
            await page.evaluate(() => document.querySelector("canvas").scrollIntoView());
            const sheet = await box("#rw-flashback");
            const liveCanvas = await box("canvas");
            // The sheet keeps to the lower half, 16px from the left, right and bottom edges.
            expect([
              sheet[0],
              sheet[2],
              sheet[1] + sheet[3],
              sheet[3] <= Math.ceil(height / 2),
            ]).toEqual([16, width - 32, height - 16, true]);
            const canvasTop = Math.max(liveCanvas[1], 0);
            expect(canvasTop).toBeLessThan(sheet[1]);
            // The point midway between the canvas's visible top and the sheet's top is the live
            // canvas's, under no flashback, Why, rail or feed sheet.
            expect(
              await page.evaluate(
                ([x, y]) => {
                  const canvas = document.querySelector("canvas");
                  const hit = document.elementFromPoint(x, y);
                  const rect = canvas.getBoundingClientRect();
                  return [
                    hit?.closest("#rw-flashback, #rw-recorded-why, .rw-rail, .rw-feed-dock") ??
                      null,
                    x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom,
                  ];
                },
                [
                  liveCanvas[0] + liveCanvas[2] / 2,
                  Math.round((canvasTop + Math.min(liveCanvas[1] + liveCanvas[3], sheet[1])) / 2),
                ],
              ),
            ).toEqual([null, true]);
            await feedFlashbackPanel
              .getByRole("button", { name: "Close flashback", exact: true })
              .click();
            expect(await feedFlashbackPanel.count()).toBe(0);
            await expect
              .poll(() => feedFlashback.evaluate((button) => button === document.activeElement))
              .toBe(true);
            await page.evaluate(() => scrollTo(0, 0));
            await feed.getByRole("button", { name: "Collapse event feed", exact: true }).click();
            // The window, not an inner container, scrolls the canvas; picking survives the scroll.
            const far = (
              await Promise.all(
                first.entities.map(async (entity) => ({
                  objectId: entity.objectId,
                  ...(await canvasPoint(entity.objectId)),
                })),
              )
            ).sort((a, b) => b.x - a.x)[0];
            const scrolled = await page.evaluate(
              ([x, y]) => {
                const canvas = document.querySelector("canvas").getBoundingClientRect();
                scrollTo(canvas.left + x - innerWidth / 2, canvas.top + y - innerHeight / 3);
                return scrollY;
              },
              [far.x, far.y],
            );
            expect(scrolled).toBeGreaterThan(0);
            await page.mouse.click(
              ...(await page.locator("canvas").evaluate(
                (canvas, [x, y]) => {
                  const { left, top } = canvas.getBoundingClientRect();
                  return [left + x, top + y];
                },
                [far.x, far.y],
              )),
            );
            await expect
              .poll(() =>
                scene
                  .getByRole("button", { name: far.objectId, exact: true })
                  .getAttribute("aria-pressed"),
              )
              .toBe("true");
          }
          expect(
            (await page.evaluate(() => globalThis.axe.run())).violations.map(
              (violation) =>
                `${violation.id}: ${violation.nodes.map((node) => node.target).join(" ")}`,
            ),
          ).toEqual([]);
        }
        await page.setViewportSize({ width: 1280, height: 720 });
        expect(sockets.length).toBe(initialSocketCount + 1);
        // The live connection status of a ready scene never resets boot.
        expect(await bootsOf(page)).toEqual([]);
        const transitions = await page.evaluate(() => globalThis.hallTransitions);
        expect(
          transitions
            .map(([status]) => status)
            .filter((status, index, all) => status !== all[index - 1]),
        ).toEqual(["connecting", "ready", "degraded", "connecting", "ready"]);
        const applied = transitions.flatMap(([, value]) => (value === null ? [] : [BigInt(value)]));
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
        await page.getByRole("button", { name: "Sign out", exact: true }).click();
        expect(await scene.count()).toBe(0);
        await page.getByLabel("Local session credential").fill("hall-inspect");
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await scene.waitFor();
        auth.revoke();
        await native.sql(
          "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-observe') WHERE principal_id='principal-runtime'",
        );
        expect(JSON.parse(await truth(membershipGrants))).toEqual([]);
        await commit({ ...weather, commandId: "command-hall-revoked" });
        await scene.waitFor({ state: "detached" });
        expect(await page.locator("#rw-observation-status").textContent()).toContain(
          "Observation: unavailable. Authorization lost.",
        );
        expect(received.filter((message) => message.type === "disconnect").at(-1)).toEqual({
          protocolVersion: 1,
          type: "disconnect",
          reason: "unauthorized",
        });
        expect(await publicState()).toEqual([undefined, ...emptyDetails]);
        expect(await commands()).toBe((BigInt(beforeCommands) + 4n).toString());
        await native.sql(
          "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe'] WHERE principal_id='principal-runtime'",
        );
        expect(JSON.parse(await truth(membershipGrants))).toEqual(["runtime:world-observe"]);
        activeAuthentication = livingHallAuthentication(provisioned);
        worker = new RuntimeWorker(activeAuthentication.authenticator, bindings, observerLogger);
        // Cross the documented 100-sequence window; history has no lifetime cutoff.
        for (let index = 0; index < 102; index++) {
          await withClient(fixture.environment, async (commandClient) => {
            const owner = new PostgreSqlCommandOwner(commandClient);
            const current = await owner.reader.hydrate(provisioned.authorization, auth.scope);
            const command = {
              ...advanceCommand(
                world,
                `browser-selection-${index}`,
                0n,
                current.document.state.revision,
              ),
              type: "resource.transfer",
              payload: {
                schemaVersion: 1,
                fromObjectId: index % 2 === 0 ? "fixture.household-water" : "fixture.water-bowl",
                toObjectId: index % 2 === 0 ? "fixture.water-bowl" : "fixture.household-water",
                kind: "water",
                quantity: 1,
              },
            };
            const result = await executeWorldCommand(commandRequest(provisioned, command), {
              journal: new PostgreSqlWorldCommandJournal(commandClient),
              behavior: provisioned.behavior,
            });
            expect(result.outcome).toBe("committed");
          });
        }
        await page.getByLabel("Local session credential").fill("hall-inspect");
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await scene.waitFor();
        const recentResponse = page.waitForResponse(
          (response) => response.url().endsWith("/v1/runtime/entity") && response.status() === 200,
        );
        await waterButton.click();
        const recent = decodeEntitySelection(await (await recentResponse).json());
        expect(recent.history.actions.map((action) => action.commandId)).toEqual(
          Array.from({ length: 100 }, (_, index) => `browser-selection-${101 - index}`),
        );
        const recorded = JSON.parse(
          await truth(`SELECT json_agg(json_build_object(
          'eventId',event_id,'actionId',attribution->>'causalRootActionId','commandId',command_id,'type',event_type,
          'partitionSequence',partition_sequence::text,'simulationTime',simulation_time::text,
          'recordedAt',to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
          ORDER BY partition_sequence DESC)::text FROM
          (SELECT * FROM clockgrove.events WHERE command_id LIKE 'browser-selection-%'
           ORDER BY partition_sequence DESC LIMIT 102) AS recent`),
        );
        expect(recent.history.actions).toEqual(recorded.slice(0, 100));
        const recentText = recorded.map(
          (action) =>
            `Action ${action.actionId}; event ${action.eventId}; command ${action.commandId}; ${action.type}; partition sequence ${action.partitionSequence}; recorded simulation time ${action.simulationTime}; recorded at ${action.recordedAt} Why action ${action.actionId} Flashback action ${action.actionId}`,
        );
        await expect.poll(() => actionRows.allTextContents()).toEqual(recentText.slice(0, 100));
        // Pointer and keyboard must expose identical ordered action rows through this panel.
        await scene.getByRole("button", { name: "fixture.cedar", exact: true }).click();
        await page.locator("canvas").click({ position: await canvasPoint("fixture.water-bowl") });
        await expect.poll(() => actionRows.allTextContents()).toEqual(recentText.slice(0, 100));
        await scene.getByRole("button", { name: "fixture.cedar", exact: true }).click();
        await scene
          .getByRole("button")
          .nth(
            pickOrdered(first).findIndex(({ objectId }) => objectId === "fixture.water-bowl") - 1,
          )
          .focus();
        await page.keyboard.press("Tab");
        await page.keyboard.press("Enter");
        await expect.poll(() => actionRows.allTextContents()).toEqual(recentText.slice(0, 100));
        await actionRows.first().getByRole("button").first().click();
        const resourceWhy = page.getByRole("region", {
          name: "Recorded resource causes",
          exact: true,
        });
        await expect
          .poll(() => resourceWhy.getByRole("listitem").allTextContents())
          .toEqual([
            `1 water at fixture.household-water: transferred from fixture.water-bowl; simulation time ${recorded[0].simulationTime}; event ${recorded[0].eventId}`,
          ]);
        await page.getByRole("button", { name: "Close Why", exact: true }).click();
        // UI-only stand-in: PostgreSQL/HTTP outside-meal proof lives in resource-why.journey.postgres.test.ts.
        await page.route("**/v1/runtime/why", async (route) => {
          // Issue 457: fetched through the same pooled request context as the direct reads.
          const response = await route.fetch({
            headers: { ...route.request().headers(), connection: "close" },
          });
          const value = await response.json();
          value.resourceCauses = [
            {
              eventId: "ui-boundary-event",
              simulationTime: "100002",
              cause: "boundary-exchange",
              kind: "food",
              quantity: 1,
              objectId: "fixture.keeper",
              boundaryId: "neighbour-bins",
              boundaryName: "Neighbour bins",
              actorId: "fixture.keeper",
              direction: "import",
            },
          ];
          await route.fulfill({ response, json: value });
        });
        await actionRows.first().getByRole("button").first().click();
        await expect
          .poll(() => resourceWhy.getByRole("listitem").allTextContents())
          .toEqual([
            "1 food at fixture.keeper: imported from outside the world at Neighbour bins (neighbour-bins) by fixture.keeper; simulation time 100002; event ui-boundary-event",
          ]);
        await page.getByRole("button", { name: "Close Why", exact: true }).click();
        await page.unroute("**/v1/runtime/why");
        // Issue 273: a recorded action's flashback starts from its event, as the runtime answers
        // that event directly, and closing it returns focus to the action's control.
        const flashbackOf = async (fields) => {
          const answer = await page.request.post(
            `http://127.0.0.1:${address.port}/v1/runtime/flashback`,
            {
              headers: { authorization: "Bearer hall-inspect", connection: "close" },
              data: { version: 1, ...auth.scope, ...fields },
            },
          );
          expect(answer.status(), await answer.text()).toBe(200);
          return decodeFlashback(await answer.json());
        };
        const flashbackPanel = page.getByRole("region", { name: "Flashback", exact: true });
        const flashbackLines = (value) =>
          value.summary.map(
            (line) =>
              `${line.kind[0].toUpperCase()}${line.kind.slice(1)}: ${line.text}${line.cites.length > 0 ? ` Cites ${line.cites.join(", ")}.` : ""}`,
          );
        // The Context section, each definition list as its terms and values in order.
        const shownContext = () =>
          flashbackPanel
            .getByRole("region", { name: "Context at the moment", exact: true })
            .locator("dl")
            .evaluateAll((lists) =>
              lists.map((list) => [...list.children].map((child) => child.textContent)),
            );
        const contextOf = ({ context }) => {
          const minutes =
            context.timeOfDayMs === null ? undefined : BigInt(context.timeOfDayMs) / 60_000n;
          const time =
            context.day === null || minutes === undefined
              ? `${context.simulationTime} ms into the world`
              : `Day ${context.day}, ${minutes / 60n}:${(minutes % 60n).toString().padStart(2, "0")} into the day`;
          const { actor } = context;
          return [
            [
              "Time",
              time,
              "Weather",
              context.rainIntensity === 0 ? "Dry" : `Rain ${context.rainIntensity / 100}%`,
              "Who was there",
              context.present.map((present) => present.label).join(", ") || "No one recorded",
              "Recorded revision",
              context.revision,
            ],
            ...(actor === null
              ? []
              : [
                  [
                    "Actor",
                    actor.label,
                    "Needs",
                    actor.needs
                      ? `hunger ${actor.needs.hunger}, wetness ${actor.needs.wetness}`
                      : "Not recorded",
                    "Wellbeing",
                    actor.wellbeing
                      ? `thirst ${actor.wellbeing.thirst}, health ${actor.wellbeing.health}, ${actor.wellbeing.comfort}`
                      : "Not recorded",
                    "Selected action",
                    actor.selectedAction
                      ? `${actor.selectedAction.kind}; target ${actor.selectedAction.targetObjectId ?? "None"}`
                      : "None recorded",
                  ],
                ]),
          ];
        };
        const actionFlashback = actionRows.first().getByRole("button", {
          name: `Flashback action ${recorded[0].actionId}`,
          exact: true,
        });
        const actionShown = page.waitForResponse(
          (response) =>
            response.url().endsWith("/v1/runtime/flashback") && response.status() === 200,
        );
        await actionFlashback.click();
        const actionMoment = await flashbackOf({ eventId: recorded[0].eventId });
        expect(decodeFlashback(await (await actionShown).json())).toEqual(actionMoment);
        expect(actionMoment.moment.commandId).toBe(recorded[0].commandId);
        await flashbackPanel
          .getByRole("heading", { name: `Flashback: event ${recorded[0].eventId}`, exact: true })
          .waitFor();
        await flashbackPanel.getByText("Flashback loaded.", { exact: true }).waitFor();
        expect(
          await flashbackPanel
            .getByRole("region", { name: "Flashback summary", exact: true })
            .getByRole("listitem")
            .allTextContents(),
        ).toEqual(flashbackLines(actionMoment));
        // SwiftShader is a software adapter, so the live tier is low: no PiP canvas, text remains.
        expect(await page.evaluate(() => globalThis.hallAdapter.tier)).toBe("low");
        await flashbackPanel
          .getByText(
            "Picture-in-picture is off at this quality tier; the frame captions and summary remain.",
            { exact: true },
          )
          .waitFor();
        expect(await flashbackPanel.locator(".rw-flashback-pip").count()).toBe(0);
        await flashbackPanel.getByRole("button", { name: "Close flashback", exact: true }).click();
        expect(await flashbackPanel.count()).toBe(0);
        expect(await actionFlashback.evaluate((button) => button === document.activeElement)).toBe(
          true,
        );
        // Each action now has Why and Flashback buttons before the earlier-history control in tab order.
        await actionRows.last().getByRole("button").last().focus();
        await page.keyboard.press("Tab");
        expect(await earlierButton.evaluate((button) => button === document.activeElement)).toBe(
          true,
        );
        const earlierResponse = page.waitForResponse(
          (response) => response.url().endsWith("/v1/runtime/entity") && response.status() === 200,
        );
        await page.keyboard.press("Enter");
        const earlier = decodeEntitySelection(await (await earlierResponse).json());
        expect(earlier.history.actions.map((action) => action.commandId)).toEqual([
          "browser-selection-1",
          "browser-selection-0",
        ]);
        expect(earlier.history.beforeSequence).toBe(null);
        expect(earlier.history.actions).toEqual(recorded.slice(100));
        await expect.poll(() => actionRows.allTextContents()).toEqual(recentText.slice(100));
        expect(await earlierButton.count()).toBe(0);
        await page.route("**/v1/runtime/entity", async (route) => {
          const input = route.request().postDataJSON();
          await route.continue({ postData: JSON.stringify({ ...input, objectId: "unknown" }) });
        });
        const unavailableResponse = page.waitForResponse(
          (response) => response.url().endsWith("/v1/runtime/entity") && response.status() === 409,
        );
        await panel.getByRole("button", { name: "Refresh selected entity", exact: true }).focus();
        await page.keyboard.press("Enter");
        const unavailable = await unavailableResponse;
        expect([unavailable.status(), await unavailable.json()]).toEqual([
          409,
          { error: "selection_unavailable" },
        ]);
        await panel.getByText("Selected entity unavailable.", { exact: true }).waitFor();
        expect(await panel.locator("dl, ol").count()).toBe(0);
        expect(await panel.getAttribute("aria-busy")).toBe("false");
        await page.unroute("**/v1/runtime/entity");
        // The deterministic day's routine choice is retained by the command owner before Why reads it.
        const whyCommand = advanceCommand(
          world,
          "browser-why-original",
          world.birth.state.simulationTime + world.behavior.policy.decisionIntervalMs,
          null,
        );
        const privateSentinels = [
          "PRIVATE-BELIEF-SENTINEL",
          "PRIVATE-MEMORY-SENTINEL",
          "PRIVATE-PERCEPTION-SENTINEL",
        ];
        await withClient(fixture.environment, async (commandClient) => {
          const result = await executeWorldCommand(commandRequest(provisioned, whyCommand), {
            journal: new PostgreSqlWorldCommandJournal(commandClient),
            behavior: provisioned.behavior,
            kernel(input) {
              const output = executeWorldKernel(input);
              if (!output.ok) return output;
              return {
                ...output,
                result: {
                  ...output.result,
                  decisionDrafts: output.result.decisionDrafts.map((draft) =>
                    draft.kind === "routine"
                      ? {
                          ...draft,
                          decision: {
                            ...draft.decision,
                            beliefRefs: [privateSentinels[0]],
                            memoryRefs: [privateSentinels[1]],
                            perceptionRefs: [privateSentinels[2]],
                          },
                        }
                      : draft,
                  ),
                },
              };
            },
          });
          expect(result.outcome).toBe("committed");
        });
        const retained = decodeCanonicalNode(
          JSON.parse(
            await truth(
              "SELECT result->'projectionDelta'->'decisionTraces'->'drafts' FROM clockgrove.command_receipts WHERE command_id = 'browser-why-original'",
            ),
          ),
        );
        expect(retained.map((draft) => draft.decision.objectId).sort()).toEqual([
          "fixture.companion",
          "fixture.dependent",
          "fixture.keeper",
          "fixture.keeper",
        ]);
        expect(retained.map((draft) => draft.decision.beliefRefs)).toEqual(
          retained.map(() => ["PRIVATE-BELIEF-SENTINEL"]),
        );
        await page.evaluate(() => globalThis.hallCurrentSocket.close());
        const whyBefore = await commands();
        const whyDurableBefore = await durable();
        await scene
          .getByText(`Canonical revision: ${whyDurableBefore.split("|")[0]}`, { exact: true })
          .waitFor();
        await page.locator("canvas").evaluate((canvas) => {
          canvas.style.display = "none";
        });
        const companionButton = scene.getByRole("button", {
          name: "fixture.companion",
          exact: true,
        });
        await companionButton.focus();
        await page.keyboard.press("Enter");
        const whyTrigger = panel
          .getByRole("button", {
            name: "Why action action-browser-why-original",
            exact: true,
          })
          .first();
        await whyTrigger.waitFor();
        // Traverse from the selection refresh control to the action using ordinary Tab input.
        await panel.getByRole("button", { name: "Refresh selected entity", exact: true }).focus();
        await page.keyboard.press("Tab");
        expect(await whyTrigger.evaluate((button) => document.activeElement === button)).toBe(true);
        const whyResponse = page.waitForResponse(
          (response) => response.url().endsWith("/v1/runtime/why") && response.status() === 200,
        );
        await page.keyboard.press("Enter");
        const whyValue = decodeRecordedWhy(await (await whyResponse).json());
        expect(whyValue.commandId).toBe("browser-why-original");
        expect(whyValue.actionId).toBe("action-browser-why-original");
        expect(whyValue.receiptStatus).toBe("committed");
        expect(whyValue.traces.status).toBe("available");
        const whyPanel = page.getByRole("region", { name: "Recorded Why", exact: true });
        await whyPanel.getByText("Recorded evidence loaded.", { exact: true }).waitFor();
        await page.setViewportSize({ width: 390, height: 844 });
        expect(
          await whyPanel.evaluate((element) => [
            getComputedStyle(element).backgroundColor,
            element.contains(document.elementFromPoint(195, 422)),
          ]),
        ).toEqual(["rgb(30, 33, 22)", true]);
        await page.setViewportSize({ width: 1280, height: 720 });
        const whyHeading = whyPanel.getByRole("heading", {
          name: "Recorded Why: browser-why-original",
          exact: true,
        });
        expect(await whyHeading.evaluate((heading) => document.activeElement === heading)).toBe(
          true,
        );
        for (const [index, { decision }] of retained.entries()) {
          const decisionPanel = whyPanel.getByRole("region", {
            name: `Decision ${index + 1}`,
            exact: true,
          });
          expect(await decisionPanel.getByRole("heading").first().textContent()).toBe(
            `Recorded decision ${index + 1} for ${decision.objectId}`,
          );
          expect(await decisionPanel.locator(":scope > dl > dd").allTextContents()).toEqual([
            String(decision.inputRevision),
            String(decision.simulationTime),
            "fixture-hall-1/clockgrove.routine-utility@1",
            decision.selectionTier,
            `${decision.selectedAction.kind}; target ${decision.selectedAction.targetObjectId ?? "None"}`,
          ]);
          expect(await decisionPanel.locator("li > p").allTextContents()).toEqual(
            decision.candidates.map(
              (candidate) =>
                `${candidate.action.kind}; target ${candidate.action.targetObjectId ?? "None"}; score ${candidate.score}; exclusion ${candidate.excludedReason ?? "None"}`,
            ),
          );
          expect(await decisionPanel.locator("li dl dt").allTextContents()).toEqual(
            decision.candidates.flatMap((candidate) => Object.keys(candidate.features).sort()),
          );
          expect(await decisionPanel.locator("li dl dd").allTextContents()).toEqual(
            decision.candidates.flatMap((candidate) =>
              Object.entries(candidate.features)
                .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
                .map(([, value]) => String(value)),
            ),
          );
        }
        const causalParents = JSON.parse(
          await truth(
            "SELECT jsonb_agg(DISTINCT scheduled_by_command_id ORDER BY scheduled_by_command_id)::text FROM clockgrove.partition_schedules WHERE completed_by_command_id = 'browser-why-original' AND scheduled_by_command_id <> 'browser-why-original'",
          ),
        );
        expect(whyValue.links).toEqual({ parents: causalParents, children: [] });
        const parentText = `Parent commands: ${causalParents.join(", ")}`;
        expect(await whyPanel.getByText(parentText, { exact: true }).textContent()).toBe(
          parentText,
        );
        expect(
          await whyPanel.getByText("Child commands: None", { exact: true }).textContent(),
        ).toBe("Child commands: None");
        // Issue 273: the Why's flashback replays the moment read-only from the journal. The panel
        // shows the runtime's own answer, the cited summary without private refs, a scrubbable
        // replay at the live tier's budget, and steps back through its causes.
        const flashbackState = [await commands(), await durable()];
        // The live renderer is held at medium (its governor paused) so the PiP's medium budget is
        // drawn: SwiftShader alone would keep the live tier at low, where there is no PiP canvas.
        await page.evaluate(() => {
          const adapter = globalThis.hallAdapter;
          globalThis.hallGovernor = adapter.governor;
          adapter.governor = undefined;
          adapter.setQuality("medium");
        });
        const flashbackOpener = whyPanel.getByRole("button", {
          name: "Flashback to this moment",
          exact: true,
        });
        const shownFlashback = page.waitForResponse(
          (response) =>
            response.url().endsWith("/v1/runtime/flashback") && response.status() === 200,
        );
        await flashbackOpener.click();
        let moment = await flashbackOf({ commandId: "browser-why-original" });
        expect(decodeFlashback(await (await shownFlashback).json())).toEqual(moment);
        expect(moment.replay.status).toBe("replayed");
        expect(moment.frames.some((frame) => frame.moment)).toBe(true);
        await flashbackPanel.getByText("Flashback loaded.", { exact: true }).waitFor();
        expect(
          await flashbackPanel
            .getByRole("region", { name: "Flashback summary", exact: true })
            .getByRole("listitem")
            .allTextContents(),
        ).toEqual(flashbackLines(moment));
        expect(await flashbackPanel.textContent()).not.toMatch(/SENTINEL/u);
        // Context at the moment: time, weather, who was there and the actor's state, as recorded;
        // the time is the one the runtime's own context line gives.
        const whyContext = contextOf(moment);
        expect(await shownContext()).toEqual(whyContext);
        const whyTime = whyContext[0][1];
        expect(
          moment.summary.some(
            (line) =>
              line.kind === "context" &&
              line.text === `It was ${whyTime[0].toLowerCase()}${whyTime.slice(1)}.`,
          ),
        ).toBe(true);
        // At the medium live tier the PiP is a second renderer, 320 x 200 CSS pixels, held to the
        // low tier at a pixel ratio of 1, drawing the journaled frames; the live handle is unchanged.
        const replay = flashbackPanel.getByRole("region", {
          name: "Flashback replay",
          exact: true,
        });
        const pip = replay.locator(".rw-flashback-pip");
        await pip.locator("canvas").waitFor();
        expect(await pip.getAttribute("data-pip-tier")).toBe("medium");
        const pipBox = await pip.boundingBox();
        // The PiP's 1px border sits outside its 320 x 200 content box.
        expect([Math.round(pipBox.width), Math.round(pipBox.height)]).toEqual([322, 202]);
        await expect
          .poll(() =>
            page.evaluate(() => {
              const live = globalThis.hallAdapter;
              const inset = globalThis.hallPipAdapter;
              return inset === undefined
                ? null
                : [
                    live === inset,
                    live.renderer.domElement.isConnected &&
                      live.renderer.domElement.closest(".rw-flashback-pip") === null,
                    inset.tier,
                    inset.pixelRatio(),
                    inset.renderer.domElement.width <= 320,
                    inset.renderer.domElement.height <= 200,
                    inset.parent === document.querySelector(".rw-flashback-pip"),
                  ];
            }),
          )
          .toEqual([false, true, "low", 1, true, true, true]);
        // The flashback keeps this one PiP renderer while it is open: the chain steps below load
        // their moments into it rather than building another.
        await page.evaluate(() => {
          globalThis.hallPipFirst = globalThis.hallPipAdapter;
        });
        const caption = (index) => {
          const frame = moment.frames[index];
          return `Frame ${index + 1} of ${moment.frames.length}: after command ${frame.commandId}, partition sequence ${frame.partitionSequence}${frame.moment ? ", the moment" : ""}.`;
        };
        const frameCaption = replay.locator("[data-flashback-frame]");
        // Playback steps through every journaled frame in order, then stops on the last: each
        // caption the replay shows while it plays is recorded and compared with the runtime's frames.
        expect(moment.frames.length).toBeGreaterThan(1);
        await replay.evaluate((region) => {
          const seen = [];
          const record = () => {
            const text = region.querySelector("[data-flashback-frame]")?.textContent ?? "";
            if (seen.at(-1) !== text) seen.push(text);
          };
          const observer = new MutationObserver(record);
          observer.observe(region, { subtree: true, childList: true, characterData: true });
          // The caption shown before the click counts too: the replay may already be at frame 1.
          record();
          globalThis.hallFlashbackCaptions = { seen, observer };
        });
        await replay.getByRole("button", { name: "Replay from start", exact: true }).click();
        await expect.poll(() => frameCaption.textContent()).toBe(caption(moment.frames.length - 1));
        await replay.getByRole("button", { name: "Play replay", exact: true }).waitFor();
        const played = await page.evaluate(() => {
          const { seen, observer } = globalThis.hallFlashbackCaptions;
          observer.disconnect();
          return seen;
        });
        // Captions before frame 1 belong to the opening autoplay; the replay starts at frame 1.
        expect(played.slice(played.lastIndexOf(caption(0))), JSON.stringify(played)).toEqual(
          moment.frames.map((_, index) => caption(index)),
        );
        const scrubber = replay.getByRole("slider", { name: "Flashback frame", exact: true });
        await scrubber.press("Home");
        await expect.poll(() => frameCaption.textContent()).toBe(caption(0));
        const momentIndex = moment.frames.findIndex((frame) => frame.moment);
        for (let index = 0; index < momentIndex; index += 1) await scrubber.press("ArrowRight");
        await expect.poll(() => frameCaption.textContent()).toBe(caption(momentIndex));
        // The PiP draws the moment's journaled projection, not the live one.
        await expect
          .poll(() => page.evaluate(() => globalThis.hallPipDrawnRevision))
          .toBe(String(moment.frames[momentIndex].projection.revision));
        // A paused PiP holding one journaled frame draws nothing more while the live view runs;
        // stepping to another frame draws again.
        const pipRenders = () => page.evaluate(() => globalThis.hallPipRenders ?? 0);
        // The draws across 30 of the page's animation frames.
        const drawsOverFrames = () =>
          page.evaluate(
            () =>
              new Promise((resolve) => {
                const before = globalThis.hallPipRenders ?? 0;
                let left = 30;
                const tick = () => {
                  if ((left -= 1) > 0) requestAnimationFrame(tick);
                  else resolve((globalThis.hallPipRenders ?? 0) - before);
                };
                requestAnimationFrame(tick);
              }),
          );
        await expect.poll(drawsOverFrames).toBe(0);
        const still = await pipRenders();
        await scrubber.press(momentIndex > 0 ? "ArrowLeft" : "ArrowRight");
        await expect.poll(pipRenders).toBeGreaterThan(still);
        await scrubber.press(momentIndex > 0 ? "ArrowRight" : "ArrowLeft");
        await expect.poll(() => frameCaption.textContent()).toBe(caption(momentIndex));
        await expect
          .poll(() => page.evaluate(() => globalThis.hallPipDrawnRevision))
          .toBe(String(moment.frames[momentIndex].projection.revision));
        // A chain step that fails keeps the walk: a 404 says the moment is not in the journal and
        // offers the moment just left; a refused read (429) offers a retry of the same step.
        const firstCause = moment.before[0];
        await page.route("**/v1/runtime/flashback", async (route) => {
          const input = route.request().postDataJSON();
          await route.continue({
            postData: JSON.stringify({ ...input, commandId: "browser-no-such-command" }),
          });
        });
        const notFound = page.waitForResponse(
          (response) =>
            response.url().endsWith("/v1/runtime/flashback") && response.status() === 404,
        );
        await flashbackPanel
          .getByRole("button", { name: `And before that: command ${firstCause}`, exact: true })
          .click();
        await notFound;
        await flashbackPanel
          .getByText(
            `Flashback not found: the journal holds no command ${firstCause} in this space.`,
            { exact: true },
          )
          .waitFor();
        await page.unroute("**/v1/runtime/flashback");
        // Issue 457: CI once timed out below waiting for "Flashback loaded." after this step, with
        // nothing to say whether the runtime answered. The step's own read is awaited first, so a
        // failure names the runtime's answer, or that none came, apart from the panel's.
        const backRead = page.waitForResponse(
          (response) =>
            response.url().endsWith("/v1/runtime/flashback") &&
            response.request().postDataJSON()?.commandId === "browser-why-original",
        );
        await flashbackPanel
          .getByRole("button", { name: "Back to command browser-why-original", exact: true })
          .click();
        const backAnswer = await backRead;
        expect(backAnswer.status(), await backAnswer.text()).toBe(200);
        await flashbackPanel
          .getByRole("heading", { name: "Flashback: command browser-why-original", exact: true })
          .waitFor();
        await flashbackPanel.getByText("Flashback loaded.", { exact: true }).waitFor();
        expect(
          await flashbackPanel
            .getByRole("region", { name: "Flashback summary", exact: true })
            .getByRole("listitem")
            .allTextContents(),
        ).toEqual(flashbackLines(moment));
        await page.route("**/v1/runtime/flashback", (route) =>
          route.fulfill({ status: 429, body: "{}" }),
        );
        await flashbackPanel
          .getByRole("button", { name: `And before that: command ${firstCause}`, exact: true })
          .click();
        await flashbackPanel
          .getByText("Flashback request refused. Try again later.", { exact: true })
          .waitFor();
        await page.unroute("**/v1/runtime/flashback");
        await flashbackPanel.getByRole("button", { name: "Retry flashback", exact: true }).click();
        await flashbackPanel
          .getByRole("heading", { name: `Flashback: command ${firstCause}`, exact: true })
          .waitFor();
        await flashbackPanel.getByText("Flashback loaded.", { exact: true }).waitFor();
        expect(
          await flashbackPanel
            .getByRole("region", { name: "Flashback summary", exact: true })
            .getByRole("listitem")
            .allTextContents(),
        ).toEqual(
          flashbackLines(
            await flashbackOf({
              commandId: firstCause,
              ...(moment.moment.objectId === null ? {} : { objectId: moment.moment.objectId }),
            }),
          ),
        );
        // Back to the Why's moment, the walk below starts again from its first cause.
        await flashbackOpener.click();
        await flashbackPanel
          .getByRole("heading", { name: "Flashback: command browser-why-original", exact: true })
          .waitFor();
        await flashbackPanel.getByText("Flashback loaded.", { exact: true }).waitFor();
        // "And before that…" follows the actor through each recorded cause while the journal has one.
        expect(moment.before).toEqual(causalParents);
        for (let step = 0; moment.before.length > 0 && step < 4; step += 1) {
          const cause = moment.before[0];
          await flashbackPanel
            .getByRole("button", { name: `And before that: command ${cause}`, exact: true })
            .click();
          moment = await flashbackOf({
            commandId: cause,
            ...(moment.moment.objectId === null ? {} : { objectId: moment.moment.objectId }),
          });
          await flashbackPanel
            .getByRole("heading", { name: `Flashback: command ${cause}`, exact: true })
            .waitFor();
          await flashbackPanel.getByText("Flashback loaded.", { exact: true }).waitFor();
          expect(
            await flashbackPanel
              .getByRole("region", { name: "Flashback summary", exact: true })
              .getByRole("listitem")
              .allTextContents(),
          ).toEqual(flashbackLines(moment));
          expect(await shownContext()).toEqual(moment.context === null ? [] : contextOf(moment));
        }
        expect(
          await page.evaluate(() => [
            globalThis.hallPipAdapter === globalThis.hallPipFirst,
            globalThis.hallPipFirst.destroyed,
            globalThis.hallPipFirst.parent === document.querySelector(".rw-flashback-pip"),
          ]),
        ).toEqual([true, false, true]);
        await flashbackPanel.getByRole("button", { name: "Close flashback", exact: true }).click();
        expect(await flashbackPanel.count()).toBe(0);
        // Closing the flashback releases its PiP renderer.
        expect(await page.evaluate(() => globalThis.hallPipFirst.destroyed)).toBe(true);
        // The live renderer goes back to its own governor at the tier it started from.
        await page.evaluate(() => {
          const adapter = globalThis.hallAdapter;
          adapter.governor = globalThis.hallGovernor;
          adapter.setQuality("low");
        });
        expect(await flashbackOpener.evaluate((button) => button === document.activeElement)).toBe(
          true,
        );
        // A Why parent command's flashback answers that command, and closing returns focus to it.
        const parentFlashback = whyPanel.getByRole("button", {
          name: `Flashback to parent command ${causalParents[0]}`,
          exact: true,
        });
        await parentFlashback.click();
        const parentMoment = await flashbackOf({ commandId: causalParents[0] });
        await flashbackPanel
          .getByRole("heading", { name: `Flashback: command ${causalParents[0]}`, exact: true })
          .waitFor();
        await flashbackPanel.getByText("Flashback loaded.", { exact: true }).waitFor();
        expect(
          await flashbackPanel
            .getByRole("region", { name: "Flashback summary", exact: true })
            .getByRole("listitem")
            .allTextContents(),
        ).toEqual(flashbackLines(parentMoment));
        // The PiP keeps the lowest live tier for the whole flashback: opened at low, it stays off
        // when the live tier recovers, and a chain step after that builds no renderer either.
        expect(await page.evaluate(() => globalThis.hallAdapter.tier)).toBe("low");
        await page.evaluate(() => {
          globalThis.hallPipBefore = globalThis.hallPipAdapter;
          const adapter = globalThis.hallAdapter;
          adapter.governor = undefined;
          adapter.setQuality("medium");
        });
        const slowed = flashbackPanel.getByText(
          "Picture-in-picture stopped when the live view slowed; the frame captions and summary remain.",
          { exact: true },
        );
        await slowed.waitFor();
        expect(parentMoment.before.length).toBeGreaterThan(0);
        await flashbackPanel
          .getByRole("button", {
            name: `And before that: command ${parentMoment.before[0]}`,
            exact: true,
          })
          .click();
        await flashbackPanel
          .getByRole("heading", {
            name: `Flashback: command ${parentMoment.before[0]}`,
            exact: true,
          })
          .waitFor();
        await flashbackPanel.getByText("Flashback loaded.", { exact: true }).waitFor();
        await slowed.waitFor();
        expect(
          await page.evaluate(() => [
            globalThis.hallPipAdapter === globalThis.hallPipBefore,
            document.querySelectorAll(".rw-flashback-pip").length,
          ]),
        ).toEqual([true, 0]);
        await page.evaluate(() => {
          const adapter = globalThis.hallAdapter;
          adapter.governor = globalThis.hallGovernor;
          adapter.setQuality("low");
        });
        await flashbackPanel.getByRole("button", { name: "Close flashback", exact: true }).click();
        expect(await parentFlashback.evaluate((button) => button === document.activeElement)).toBe(
          true,
        );
        // The timeline's flashback starts from its event's id, as the runtime answers that event.
        const timelineFlashback = page
          .getByRole("region", { name: "Timeline", exact: true })
          .getByRole("button", { name: /^Flashback event /u });
        await timelineFlashback.waitFor();
        const timelineEvent = (await timelineFlashback.getAttribute("data-flashback-opener")).slice(
          "timeline:".length,
        );
        const timelineShown = page.waitForResponse(
          (response) =>
            response.url().endsWith("/v1/runtime/flashback") && response.status() === 200,
        );
        await timelineFlashback.click();
        const timelineMoment = await flashbackOf({ eventId: timelineEvent });
        expect(decodeFlashback(await (await timelineShown).json())).toEqual(timelineMoment);
        await flashbackPanel
          .getByRole("heading", { name: `Flashback: event ${timelineEvent}`, exact: true })
          .waitFor();
        await flashbackPanel.getByText("Flashback loaded.", { exact: true }).waitFor();
        expect(
          await flashbackPanel
            .getByRole("region", { name: "Flashback summary", exact: true })
            .getByRole("listitem")
            .allTextContents(),
        ).toEqual(flashbackLines(timelineMoment));
        await flashbackPanel.getByRole("button", { name: "Close flashback", exact: true }).click();
        expect(
          await timelineFlashback.evaluate((button) => button === document.activeElement),
        ).toBe(true);
        // A flashback reads the journal only: no command, revision or simulation time changed.
        expect([await commands(), await durable()]).toEqual(flashbackState);
        // The Why's own keyboard path below starts from its heading, as it did before the flashback.
        await whyHeading.focus();
        const sharedResponses = [];
        for (const [endpoint, fields] of [
          ["scene", {}],
          ["entity", { objectId: "fixture.companion" }],
          ["why", { commandId: "browser-why-original" }],
        ]) {
          const observed = await page.request.post(
            `http://127.0.0.1:${address.port}/v1/runtime/${endpoint}`,
            {
              headers: { authorization: "Bearer hall-inspect", connection: "close" },
              data: { version: 1, ...auth.scope, ...fields },
            },
          );
          expect(observed.status()).toBe(200);
          sharedResponses.push(await observed.json());
        }
        for (const [fields, credential, status, body] of [
          [{ commandId: "unknown" }, "hall-inspect", 404, { error: "command_not_found" }],
          [
            { commandId: "browser-why-original", spaceId: "foreign-space" },
            "hall-inspect",
            403,
            { error: "authorization_refused" },
          ],
          [
            { commandId: "browser-why-original" },
            "invalid",
            401,
            { error: "authentication_refused" },
          ],
        ]) {
          const rejected = await page.request.post(
            `http://127.0.0.1:${address.port}/v1/runtime/why`,
            {
              headers: { authorization: `Bearer ${credential}`, connection: "close" },
              data: { version: 1, ...auth.scope, ...fields },
            },
          );
          const failure = await rejected.json();
          expect([rejected.status(), failure]).toEqual([status, body]);
          sharedResponses.push(failure);
        }
        const originalWhyText = await whyPanel.textContent();
        await page.addScriptTag({
          content: await readFile(require.resolve("axe-core/axe.min.js"), "utf8"),
        });
        expect((await page.evaluate(() => globalThis.axe.run())).violations).toEqual([]);
        expect(await commands()).toBe(whyBefore);
        expect(await durable()).toBe(whyDurableBefore);
        const later = {
          ...advanceCommand(world, "browser-why-later-weather", 0n, null),
          type: "world.weather.set",
          payload: { schemaVersion: 2, rainIntensity: 1000 },
        };
        await commit(later);
        const laterRevision = (await durable()).split("|")[0];
        await scene.getByText(`Canonical revision: ${laterRevision}`, { exact: true }).waitFor();
        expect(await whyPanel.textContent()).toBe(originalWhyText);
        expect(
          await panel
            .getByText("Earned simulation time: 8726400000", { exact: true })
            .textContent(),
        ).toBe("Earned simulation time: 8726400000");
        for (const secret of [
          ...privateSentinels,
          "test-auth",
          "hall-inspect",
          "principal-hall-observer",
          "membership-hall",
          "persona-hall",
          "authority:browser-why-original",
          "privacyCeiling",
          "commandBytes",
        ]) {
          expect((await page.locator("body").textContent()).includes(secret)).toBe(false);
          expect(JSON.stringify([whyValue, ...sharedResponses]).includes(secret)).toBe(false);
          expect(JSON.stringify(observerTelemetry).includes(secret)).toBe(false);
        }
        const observerOutput = [];
        await page.keyboard.press("Tab");
        expect(
          await whyPanel
            .getByRole("button", { name: "Close Why", exact: true })
            .evaluate((button) => document.activeElement === button),
        ).toBe(true);
        await page.keyboard.press("Enter");
        expect(await whyPanel.count()).toBe(0);
        expect(await whyTrigger.evaluate((button) => document.activeElement === button)).toBe(true);
        await page.route("**/v1/runtime/why", (route) =>
          route.fulfill({ json: { "OPERATOR-DECODE-SENTINEL": true } }),
        );
        await page.keyboard.press("Enter");
        await whyPanel.getByText("Recorded evidence unavailable.", { exact: true }).waitFor();
        expect(await page.evaluate(() => globalThis.hallQueryError)).toBe(
          "Runtime request refused (503)",
        );
        observerOutput.push(await page.locator("body").textContent());
        await whyPanel.getByRole("button", { name: "Close Why", exact: true }).click();
        await page.unroute("**/v1/runtime/why");
        // A held obsolete authorization failure cannot erase a newer entity selection.
        const { promise: lateWhyGate, resolve: releaseWhy } = Promise.withResolvers();
        const { promise: lateWhySettled, resolve: settleLateWhy } = Promise.withResolvers();
        await page.route("**/v1/runtime/why", async (route) => {
          await lateWhyGate;
          await route.fulfill({
            status: 403,
            contentType: "application/json",
            body: JSON.stringify({
              error: "authorization_refused",
              diagnostic: "OPERATOR-FAILURE-SENTINEL",
            }),
          });
          settleLateWhy();
        });
        try {
          const heldRequest = page.waitForRequest((request) =>
            request.url().endsWith("/v1/runtime/why"),
          );
          await page.keyboard.press("Enter");
          await heldRequest;
          await scene.getByRole("button", { name: "fixture.keeper", exact: true }).focus();
          await page.keyboard.press("Enter");
          await panel
            .getByRole("heading", { name: "Selected entity: fixture.keeper", exact: true })
            .waitFor();
          releaseWhy();
          await lateWhySettled;
          await panel
            .getByText(
              "Selected entity at canonical revision " +
                laterRevision +
                ", canonical time 8726400000. Derived non-canonical earned time 8726400000.",
              { exact: true },
            )
            .waitFor();
          expect(await whyPanel.count()).toBe(0);
          expect(await scene.count()).toBe(1);
        } finally {
          releaseWhy();
          await page.unroute("**/v1/runtime/why");
        }
        expect((await page.evaluate(() => globalThis.axe.run())).violations).toEqual([]);
        expect(await commands()).toBe((BigInt(whyBefore) + 1n).toString());
        // An event of a command with retained routine decisions opens the same command's Why from the feed.
        const openFeed = feed.getByRole("button", { name: "Open event feed", exact: true });
        if (await openFeed.isVisible()) await openFeed.click();
        const whyEventId = await truth(
          "SELECT event_id FROM clockgrove.events WHERE command_id='browser-why-original' AND event_type='routine.selected' ORDER BY partition_sequence DESC LIMIT 1",
        );
        await feed.locator(`[data-event-id="${whyEventId}"]`).click();
        const eventWhy = page.getByRole("region", { name: "Recorded Why", exact: true });
        await eventWhy
          .getByRole("heading", { name: "Recorded Why: browser-why-original", exact: true })
          .waitFor();
        await eventWhy.getByText(`Started from event ${whyEventId}`, { exact: true }).waitFor();
        await eventWhy.getByText("receipt: canonical", { exact: true }).waitFor();
        expect(
          await eventWhy.getByRole("heading", { name: /^Recorded decision 1 for / }).count(),
        ).toBe(1);
        // Both destinations are durably provisioned and explicitly authorized; no projection fixture is invented.
        const destination = await provisionTestWorld(
          fixture,
          await testWorld("fixture"),
          "principal-runtime",
        );
        const destinationScope = {
          ...destination.partition.target,
          spaceId: destination.partition.route.spaceId,
        };
        await native.sql(`INSERT INTO clockgrove.world_memberships
          (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          SELECT '${destinationScope.tenantId}','${destinationScope.worldId}','${destinationScope.timelineId}','${destinationScope.spaceId}',
          principal_id,'membership-browser-destination','persona-browser-destination',roles,grants,privacy_ceiling,committed_at
          FROM clockgrove.world_memberships WHERE space_id='${auth.scope.spaceId}' AND principal_id='principal-runtime'`);
        expect((await attachments(auth.scope)).length).toBe(1);
        // Sign-in reads the directory once, so the new membership is listed after the next sign-in.
        await page.getByRole("button", { name: "Sign out", exact: true }).click();
        expect([await publicState(), await scene.count()]).toEqual([
          [undefined, ...emptyDetails],
          0,
        ]);
        await page.getByLabel("Local session credential").fill("hall-inspect");
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await scene.getByRole("heading", { name: auth.scope.worldId, exact: true }).waitFor();
        const selector = page.getByLabel("World", { exact: true });
        expect(await selector.locator("option").allTextContents()).toEqual(
          await observableLabels(),
        );
        expect(await selector.inputValue()).toBe(routeOf(auth.scope));
        // The renderer loads its reviewed atlas before presenting; its outcome lands before the
        // destination's presentation is made to fail, so only the destination's boots are read.
        await expect
          .poll(() => page.evaluate(() => globalThis.hallBoots.at(-1)?.[0].terminal === true))
          .toBe(true);
        await page.evaluate(() => {
          globalThis.replacedObserver = globalThis.hallSession.observation;
          globalThis.replacedMessage = globalThis.replacedObserver.socket.onmessage;
          // The destination's placeholder presentation fails after its renderer loaded.
          globalThis.hallFailPresent = true;
          globalThis.hallPresentedRevision = undefined;
          globalThis.hallBoots = [];
        });
        const successorOpened = page.waitForEvent("websocket").then(() => attachments(auth.scope));
        await selector.selectOption({
          label: `${destinationScope.worldId} / ${destinationScope.spaceId}`,
        });
        expect(await successorOpened).toEqual([]);
        await scene.getByRole("heading", { name: destinationScope.worldId, exact: true }).waitFor();
        await scene
          .getByText("Canvas unavailable. The complete scene is available below.", { exact: true })
          .waitFor();
        const switched = routeOf(destinationScope);
        const destinationRevision = await truth(
          `SELECT revision FROM clockgrove.partition_states WHERE partition_id = '${destination.partition.route.partitionId}'`,
        );
        expect(await bootsOf(page)).toEqual(
          progression(switched, destinationRevision, 1, [
            ["critical_assets_ready", switched, destinationRevision, null, null, 1],
            ["text_ready", switched, destinationRevision, "assets_unavailable", null, 1],
          ]),
        );
        expect([
          page.url(),
          (await publicState()).slice(1),
          await page.locator("input").count(),
        ]).toEqual([`${origin}${routeOf(destinationScope)}`, emptyDetails, 0]);
        expect(
          (await attachments(destinationScope)).map((attachment) => [
            attachment.principalId,
            attachment.audience.spaceId,
          ]),
        ).toEqual([["principal-runtime", destinationScope.spaceId]]);
        await page.evaluate(
          (message) => globalThis.replacedMessage({ data: JSON.stringify(message) }),
          received[0],
        );
        expect(await page.evaluate(() => globalThis.replacedObserver.projection)).toBeUndefined();
        expect((await publicState())[0].worldId).toBe(destinationScope.worldId);
        const recoveryQuery =
          "SELECT jsonb_agg(to_jsonb(state) ORDER BY partition_id)::text FROM clockgrove.partition_states state";
        const recoveryBefore = [await commands(), await truth(recoveryQuery)];
        // Compatibility rejection of an actual native snapshot on the live socket; while hallSkew
        // is set, every snapshot the runtime sends after it carries the same unsupported version.
        const destinationSnapshot = received.findLast((message) => message.type === "snapshot");
        const unsupported = (name) =>
          page.getByRole("region", { name: `Unsupported ${name} version`, exact: true });
        const resumes = () =>
          sent
            .filter((message) => message.type === "resume")
            .map((message) => message.lastAppliedRevision);
        const refreshText = "Refresh to load the current deployment.";
        // A newer server version is final at once: every screen offers Refresh.
        for (const [field, name, explanation] of [
          [
            "protocolVersion",
            "scene protocol",
            `The world's scene protocol version is newer than this client supports, so no scene is shown. ${refreshText}`,
          ],
          [
            "projectionVersion",
            "projection",
            `The world's projection version is newer than this client supports, so no scene is shown. ${refreshText}`,
          ],
          [
            "assetManifestVersion",
            "asset-manifest",
            `The world's asset-manifest version is not supported by this client, so no scene is shown. ${refreshText}`,
          ],
          [
            "clientVersion",
            "client",
            `This client version is not supported by the world, so no scene is shown. ${refreshText}`,
          ],
        ]) {
          const resumed = resumes().length;
          const opened = sockets.length;
          await page.evaluate(
            ({ message, field }) => {
              globalThis.hallSkew = field;
              globalThis.hallBoots = [];
              globalThis.hallTransitionStart = globalThis.hallTransitions.length;
              globalThis.hallSession.observation.socket.onmessage({
                data: globalThis.hallSkewed(JSON.stringify(message)),
              });
            },
            { message: destinationSnapshot, field },
          );
          await unsupported(name).waitFor();
          expect([
            await scene.count(),
            await page.locator("#rw-observation-status, #rw-arrival-status").allTextContents(),
            await unsupported(name).getByRole("alert").textContent(),
            await unsupported(name).getByRole("button").allTextContents(),
            await unsupported(name).evaluate((screen) => screen === document.activeElement),
            await publicState(),
            await page.locator("canvas").count(),
            (
              await page.evaluate(() =>
                globalThis.hallTransitions.slice(globalThis.hallTransitionStart),
              )
            ).filter(([status], index, all) => status !== all[index - 1]?.[0]),
            resumes().slice(resumed),
            [
              sockets.length - opened,
              await page.evaluate(() => globalThis.hallSession.observation.socket),
            ],
            await bootsOf(page),
          ]).toEqual([
            0,
            [`Observation: unsupported ${name} version. `, ""],
            explanation,
            ["Refresh"],
            true,
            [undefined, ...emptyDetails],
            0,
            [["unsupported version", null]],
            [],
            [0, undefined],
            [],
          ]);
          // The retired socket finishes closing before another opens.
          await expect.poll(() => sockets.at(-1).isClosed()).toBe(true);
          // Refresh reloads the current deployment at the same route, which signs the page out.
          const before = navigations;
          await unsupported(name).getByRole("button", { name: "Refresh", exact: true }).click();
          await page.getByLabel("Local session credential").waitFor();
          expect([navigations - before, page.url()]).toEqual([1, `${origin}${switched}`]);
          await page.getByLabel("Local session credential").fill("hall-inspect");
          await page.getByRole("button", { name: "Sign in", exact: true }).click();
          await scene
            .getByRole("heading", { name: destinationScope.worldId, exact: true })
            .waitFor();
          // The renderer loads its reviewed atlas before presenting; its outcome lands first.
          await expect
            .poll(() => page.evaluate(() => globalThis.hallBoots.some(([boot]) => boot.terminal)))
            .toBe(true);
        }
        expect([await commands(), await truth(recoveryQuery)]).toEqual(recoveryBefore);
        await page.evaluate(
          (message) =>
            globalThis.hallSession.observation.socket.onmessage({
              data: JSON.stringify({
                ...message,
                lane: "operator",
                payload: "OPERATOR-LANE-SENTINEL",
              }),
            }),
          received.at(-1),
        );
        await scene.waitFor({ state: "detached" });
        observerOutput.push(await page.locator("body").textContent(), observerTelemetry, received);
        for (const secret of [
          ...privateSentinels,
          "privacyCeiling",
          "commandBytes",
          "OPERATOR-DECODE-SENTINEL",
          "OPERATOR-FAILURE-SENTINEL",
          "OPERATOR-LANE-SENTINEL",
        ])
          expect(JSON.stringify(observerOutput).includes(secret)).toBe(false);
        await page.getByRole("button", { name: "Sign out", exact: true }).click();
        await expect.poll(() => attachments(destinationScope)).toEqual([]);
        expect(await scene.count()).toBe(0);
        await expect
          .poll(() => sockets.map((socket) => socket.isClosed()))
          .toEqual(Array(sockets.length).fill(true));

        // issue 810: two browsers in one space, one with relationship-private access, get different
        // server-decided views; the unprivileged one never holds a private field.
        await truth(
          `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition"]}' WHERE principal_id='principal-runtime';
          UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe') WHERE principal_id='principal-outsider'`,
        );
        const observe = async (credential, options = {}) => {
          const { lateAssets, dropSnapshot, ...contextOptions } = options;
          const viewer = await (await browser.newContext(contextOptions)).newPage();
          if (dropSnapshot)
            await viewer.addInitScript(() => {
              globalThis.hallDropSnapshot = true;
              globalThis.hallHoldSnapshot = true;
            });
          let releaseAssets;
          let assetsHeld;
          if (lateAssets) {
            const held = new Promise((resolve) => {
              releaseAssets = resolve;
            });
            // Resolves once the route itself holds the renderer's atlas request.
            let holding;
            assetsHeld = new Promise((resolve) => {
              holding = resolve;
            });
            await viewer.route("**/fixture-world.png", async (route) => {
              holding();
              await held;
              await route.continue();
            });
          }
          await viewer.addInitScript(() => {
            // Each socket's path and whether it ever opened and has closed.
            globalThis.hallSocketLog = [];
            globalThis.WebSocket = class extends WebSocket {
              constructor(...args) {
                super(...args);
                globalThis.hallCurrentSocket = this;
                const entry = { path: new URL(this.url).pathname, opened: false, closed: false };
                globalThis.hallSocketLog.push(entry);
                EventTarget.prototype.addEventListener.call(this, "open", () => {
                  entry.opened = true;
                });
                EventTarget.prototype.addEventListener.call(this, "close", () => {
                  entry.closed = true;
                });
              }
            };
          });
          const frames = [];
          const sockets = [];
          viewer.on("websocket", (socket) => {
            sockets.push(socket);
            socket.on("framereceived", ({ payload }) => frames.push(String(payload)));
          });
          await viewer.goto(`${origin}${routeOf(auth.scope)}`);
          await viewer.getByLabel("Local session credential").fill(credential);
          await viewer.getByRole("button", { name: "Sign in", exact: true }).click();
          if (dropSnapshot) {
            await expect
              .poll(() => viewer.locator("#rw-observation-status").textContent())
              .toContain("degraded");
            await expect
              .poll(() => viewer.evaluate(() => typeof globalThis.hallReleaseSnapshot))
              .toBe("function");
            await viewer.evaluate(() => {
              globalThis.hallHoldSnapshot = false;
              globalThis.hallReleaseSnapshot();
            });
          }
          await viewer
            .getByRole("region", { name: "Living scene" })
            .getByRole("heading", { name: auth.scope.worldId, exact: true })
            .waitFor();
          const held = () =>
            viewer.evaluate(() =>
              JSON.stringify(
                globalThis.hallSession.queries.getQueryData(["living-scene", "projection"]),
                (_key, value) => (typeof value === "bigint" ? value.toString() : value),
              ),
            );
          const memories = () =>
            viewer.getByRole("list", { name: "Private memories" }).getByRole("listitem");
          return { viewer, frames, sockets, held, memories, releaseAssets, assetsHeld };
        };
        const kin = await observe("hall-inspect");
        const stranger = await observe("outsider-session-token");
        const remembered = [
          "fixture.dependent belief about fixture.snack-dish: 2000",
          "fixture.dependent belief about fixture.snack-dish: 2000",
          "fixture.dependent belief about fixture.snack-dish: 6000",
          "fixture.keeper belief about fixture.snack-dish: 3000",
          "fixture.keeper memory about fixture.snack-dish: 1500",
          "fixture.keeper memory about fixture.snack-dish: 1500",
          "fixture.keeper memory about fixture.snack-dish: 1500",
        ];
        await expect.poll(() => kin.memories().allTextContents()).toEqual(remembered);
        const entitiesOf = async (target) => JSON.parse(await target.held()).scene.entities;
        expect(await entitiesOf(stranger)).toEqual(await entitiesOf(kin));
        const strangerOutput = async () => [
          await stranger.held(),
          await stranger.viewer.locator("body").textContent(),
          stranger.frames,
        ];
        expect(await stranger.memories().count()).toBe(0);
        for (const secret of ["scripted:", "privateCognition", "belief about", "memory about"])
          expect(JSON.stringify(await strangerOutput()).includes(secret)).toBe(false);
        // F13: an observer without inspect authority sees the inspector denial.
        await kin.viewer.evaluate(() =>
          globalThis.hallSession.explainReceipt("browser-why-original"),
        );
        await kin.viewer.getByRole("button", { name: "Inspect command", exact: true }).click();
        await kin.viewer
          .getByText("Inspector denied. This session lacks inspection authority.", { exact: true })
          .waitFor();
        activeAuthentication.grant("runtime:world-inspect");
        await kin.viewer.getByRole("button", { name: "Inspect command", exact: true }).click();
        await kin.viewer
          .getByText("Inspector command browser-why-original: committed.", { exact: true })
          .waitFor();
        activeAuthentication.revoke();
        activeAuthentication.grant("runtime:world-observe");
        await kin.viewer.getByRole("button", { name: "Close Why", exact: true }).click();
        // F1: deliberately close the first socket before its snapshot reaches the client.
        const dropped = await observe("hall-inspect", { dropSnapshot: true });
        await expect
          .poll(() =>
            dropped.viewer.evaluate(() =>
              globalThis.hallTransitions.map(([status]) => status).includes("degraded"),
            ),
          )
          .toBe(true);
        expect(
          dropped.sockets.filter((socket) => new URL(socket.url()).pathname === "/v1/projection")
            .length,
        ).toBe(2);
        await dropped.viewer.context().close();
        // S4: the browser goes offline, reports recovery, and resumes the committed scene.
        const offlineFrom = await stranger.viewer.evaluate(() => globalThis.hallSocketLog.length);
        await stranger.viewer.context().setOffline(true);
        await stranger.viewer.evaluate(() => globalThis.hallCurrentSocket.close());
        await expect
          .poll(() => stranger.viewer.locator("#rw-observation-status").textContent())
          .toContain("Recovering committed scene");
        // A reconnect attempt runs while offline and fails without opening; the client keeps
        // recovering rather than giving up.
        await expect
          .poll(() =>
            stranger.viewer.evaluate(
              (from) =>
                globalThis.hallSocketLog
                  .slice(from)
                  .some(
                    ({ path, opened, closed }) => path === "/v1/projection" && closed && !opened,
                  ),
              offlineFrom,
            ),
          )
          .toBe(true);
        expect([
          await stranger.viewer.locator("#rw-observation-status").textContent(),
          JSON.parse(await stranger.held()).status,
        ]).toEqual([expect.stringContaining("degraded. Recovering committed scene"), "degraded"]);
        await stranger.viewer.context().setOffline(false);
        await expect.poll(async () => JSON.parse(await stranger.held()).status).toBe("ready");
        // F4: the stored session expires; an ordinary read denies it until a renewed session signs in.
        // From here the shell's runtime reads verify credentials in the product's session store.
        worker = new RuntimeWorker(
          activeAuthentication.sessionStoreAuthenticator(fixture.environment),
          bindings,
          observerLogger,
        );
        await native.sql(
          `UPDATE clockgrove_auth.session SET "expiresAt"=now()-interval '1 second' WHERE token='outsider-session-token'`,
        );
        expect(
          (
            await native.request(
              "/v1/runtime/scene",
              { version: 1, ...auth.scope },
              "outsider-session-token",
            )
          ).status,
        ).toBe(401);
        await stranger.viewer
          .getByRole("region", { name: "Living scene" })
          .getByRole("listitem")
          .getByRole("button")
          .first()
          .click();
        await expect
          .poll(() => stranger.viewer.locator("#rw-observation-status").textContent())
          .toContain("Authorization lost");
        await native.sql(
          `UPDATE clockgrove_auth.session SET "expiresAt"=now()+interval '1 hour' WHERE token='outsider-session-token'`,
        );
        await stranger.viewer.getByLabel("Local session credential").fill("outsider-session-token");
        await stranger.viewer.getByRole("button", { name: "Sign in", exact: true }).click();
        await stranger.viewer.getByRole("region", { name: "Living scene" }).waitFor();
        // issue 809: the golden hall with rain, on a touch viewer that prefers reduced motion.
        const attached = (await attachments(auth.scope)).length;
        // S12: snapshot arrives before the held atlas, with no false scene_ready; release recovers.
        const touch = await observe("hall-inspect", {
          hasTouch: true,
          reducedMotion: "reduce",
          lateAssets: true,
        });
        const hall = touch.viewer;
        await touch.assetsHeld;
        // While the route holds the atlas request: snapshot ready, no later milestone, no canvas.
        expect(
          await hall.evaluate(() => [
            globalThis.hallBoots.at(-1)[0].state,
            globalThis.hallBoots.some(([boot]) =>
              ["critical_assets_ready", "scene_ready", "text_ready"].includes(boot.state),
            ),
            globalThis.hallRendererPresentInvoked,
            document.querySelector(".rw-shell").dataset.canvas,
          ]),
        ).toEqual(["snapshot_ready", false, false, "false"]);
        await hall.getByText(/^Arrival: snapshot ready at revision /u).waitFor();
        touch.releaseAssets();
        await hall.getByText(/^Arrival: scene ready at revision /u).waitFor();
        await expect
          .poll(() => hall.evaluate(() => globalThis.hallAdapter?.atlasTextures.length > 0))
          .toBeTruthy();
        await expect
          .poll(() =>
            hall.evaluate(() => globalThis.hallAdapter?.metrics.firstRenderMs !== undefined),
          )
          .toBeTruthy();
        const golden = JSON.parse(await touch.held()).scene;
        expect(golden.weather.rainIntensity).toBeGreaterThan(0);
        const { budgets } = JSON.parse(
          await readFile(path.join(root, "apps/web/scene-budgets.json"), "utf8"),
        );
        // Issue 457: patchApplicationMs is the draw of a committed patch. The animating viewer has
        // drawn no commit since it booted, so its slowest-draw record held only its boot redraw
        // once the atlas loaded, made while the other viewers boot. For each of 9 draws the record
        // is cleared, one command is committed (the rain the hall already shows), and the record is
        // read once the viewer has drawn that revision.
        const patchDraws = [];
        for (let draw = 0; draw < 9; draw += 1) {
          await kin.viewer.evaluate(() => {
            globalThis.hallAdapter.metrics.patchMs = 0;
          });
          await commit({
            ...weather,
            commandId: `browser-budget-patch-${draw}`,
            payload: { schemaVersion: 2, rainIntensity: Number(golden.weather.rainIntensity) },
          });
          const patchedRevision = (await durable()).split("|")[0];
          await expect
            .poll(() => kin.viewer.evaluate(() => globalThis.hallDrawnRevision))
            .toBe(patchedRevision);
          patchDraws.push(await kin.viewer.evaluate(() => globalThis.hallAdapter.metrics.patchMs));
        }
        // Frame time is sampled over this settled window on the animating viewer, so the golden
        // hall's boot in the touch viewer does not count towards it. The window is one full
        // 120-frame sample (FRAME_SAMPLES), however long the runner takes to draw it.
        await kin.viewer.evaluate(() => {
          globalThis.hallAdapter.metrics.frameMs.length = 0;
        });
        await expect
          .poll(() => kin.viewer.evaluate(() => globalThis.hallAdapter.metrics.frameMs.length))
          .toBe(120);
        const drawnState = () =>
          hall.evaluate(() => {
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
              weather: [adapter.scene.userData.night, adapter.rain.visible],
              reducedMotion: adapter.reducedMotion,
              metrics: adapter.metrics,
            };
          });
        const placed = pickOrdered(golden).filter((entity) =>
          golden.frames.some((frame) => frame.frameId === entity.pose.frameId),
        );
        const points = placed.map((entity) => isoPoint(golden, entity.objectId));
        const extent = (values) => Math.max(...values) - Math.min(...values);
        const timeOfDay = Number(BigInt(golden.simulationTime) % 86_400_000n);
        const state = await drawnState();
        expect(state.backend).toBe(backend);
        if (backend === "webgpu") expect(state.architecture).toBe("swiftshader");
        else expect(state.renderer).toMatch(/SwiftShader/i);
        process.stdout.write(
          `Renderer correctness: ${JSON.stringify({
            backend: state.backend,
            architecture: state.architecture,
            renderer: state.renderer,
          })}\n`,
        );
        // Drawn front to back in pick order, under a fixed unrotated camera framed on the hall.
        expect([state.byDepth, state.camera, state.bounds, state.inside, state.weather]).toEqual([
          placed.map((entity) => entity.objectId),
          [0, 1],
          [
            ...isoCentre(golden),
            Math.max(
              extent(points.map(({ x }) => x)) + 320,
              Math.max(640, (400 * state.viewport[0]) / state.viewport[1]) / 0.75,
            ),
            Math.max(
              extent(points.map(({ y }) => y)) + 320,
              Math.max(400, (640 * state.viewport[1]) / state.viewport[0]) / 0.75,
            ),
          ],
          true,
          [timeOfDay < 21_600_000 || timeOfDay >= 64_800_000, true],
        ]);
        // Budgets (plan §9.3) hold on the golden hall with rain enabled and animating: they are read
        // from the viewer without reduced motion, so rain advances and sprites play.
        const animated = await kin.viewer.evaluate(() => {
          const adapter = globalThis.hallAdapter;
          return {
            weather: [adapter.rain.visible, adapter.reducedMotion],
            rainFrames: adapter.atlas.get("rain/loop")?.frames.length ?? 0,
            metrics: adapter.metrics,
          };
        });
        expect([animated.weather, animated.rainFrames > 1]).toEqual([[true, false], true]);
        // issue 21: the budgets below are read while every puddle and light shows, the looping ones
        // animating (the window is one static frame); the reduced-motion viewer holds them still.
        const kinEffects = await effectState(kin.viewer);
        const heldEffects = await effectState(hall);
        const roles = kinEffects.map(({ role }) => role);
        expect([
          roles.length,
          kinEffects.map(({ role, shown, playing }) => [role, shown, playing]),
          heldEffects.map(({ role, shown, playing }) => [role, shown, playing]),
        ]).toEqual([
          (await puddleSites()).length + 2,
          roles.map((role) => [role, true, role !== "window"]),
          roles.map((role) => [role, true, false]),
        ]);
        const runtime = animated.metrics;
        const frames = [...runtime.frameMs].sort((a, b) => a - b);
        // §17: the animating viewer reports its frame time as frame_ms:p95 points, one per
        // 120-frame window, each a positive interval.
        const framePoints = await kin.viewer.evaluate(() =>
          globalThis.hallMeasurements.points().filter(({ name }) => name === "frame_ms"),
        );
        expect(framePoints.length).toBeGreaterThan(0);
        for (const { category, value } of framePoints) {
          expect(category).toBe("p95");
          expect(value).toBeGreaterThan(0);
        }
        // Reconnect: from the page observing its scene socket drop to the next ready scene.
        const reconnectMs = await hall.evaluate(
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
          `scene runtime budgets measured: ${JSON.stringify({ backend: state.backend, ...measured, patchDraws })}\n`,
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
        // Wheel zoom stops at its bounds and dragging never pans the view out of its bounds.
        const mouse = kin.viewer;
        const camera = () =>
          mouse.evaluate(() => {
            const adapter = globalThis.hallAdapter;
            const view = adapter.camera;
            const bounds = adapter.bounds;
            return [
              view.rotation.z,
              view.zoom,
              view.position.x + view.left / view.zoom >= bounds.x - 0.01 &&
                view.position.x + view.right / view.zoom <= bounds.x + bounds.width + 0.01 &&
                -view.position.y - view.top / view.zoom >= bounds.y - 0.01 &&
                -view.position.y - view.bottom / view.zoom <= bounds.y + bounds.height + 0.01,
              view.position.x + view.left / view.zoom,
            ];
          });
        await mouse.locator("canvas").scrollIntoViewIfNeeded();
        const canvasBox = await mouse.locator("canvas").boundingBox();
        const middle = [canvasBox.x + canvasBox.width / 2, canvasBox.y + canvasBox.height / 2];
        await mouse.mouse.move(...middle);
        for (const [delta, zoom] of [
          [-100, 2],
          [100, 0.75],
        ]) {
          for (let step = 0; step < 16; step += 1) await mouse.mouse.wheel(0, delta);
          await expect.poll(async () => (await camera()).slice(0, 3)).toEqual([0, zoom, true]);
        }
        const panned = (await camera())[3];
        await mouse.mouse.move(...middle);
        await mouse.mouse.down();
        await mouse.mouse.move(middle[0] - 300, middle[1] - 180, { steps: 8 });
        await mouse.mouse.up();
        const [, , inside, scrolled] = await camera();
        expect([inside, scrolled > panned]).toEqual([true, true]);
        expect((await drawnState()).reducedMotion).toBe(true);
        // Touch taps on overlapping sprites cycle through them in pick order (§4.4), at zoom 1.
        await hall.evaluate((centre) => {
          const camera = globalThis.hallAdapter.camera;
          camera.zoom = 1;
          camera.position.set(centre[0], -centre[1], camera.position.z);
          camera.updateProjectionMatrix();
        }, isoCentre(golden));
        await hall.locator("canvas").scrollIntoViewIfNeeded();
        const touchBox = await hall.locator("canvas").boundingBox();
        const den = isoPoint(golden, "fixture.den");
        const [cx, cy] = isoCentre(golden);
        const tapped = placed
          .filter((entity) => {
            const at = isoPoint(golden, entity.objectId);
            return Math.hypot(at.x - den.x, at.y - den.y) <= 24;
          })
          .map((entity) => entity.objectId);
        expect(tapped.length).toBeGreaterThan(2);
        const pressed = hall
          .getByRole("region", { name: "Living scene" })
          .getByRole("listitem")
          .getByRole("button", { pressed: true });
        for (const objectId of [...tapped, tapped[0]]) {
          const scale = Math.min(touchBox.width / 640, touchBox.height / 400);
          await hall.touchscreen.tap(
            touchBox.x + touchBox.width / 2 + (den.x - cx) * scale,
            touchBox.y + touchBox.height / 2 + (den.y - cy) * scale,
          );
          await expect.poll(() => pressed.textContent()).toBe(objectId);
        }
        // Reduced motion snaps a short committed move, and a cue draws once per dedupe key.
        const moved = await hall.evaluate(() => {
          const adapter = globalThis.hallAdapter;
          const committed = globalThis.hallSession.getSnapshot().projection;
          const [entity] = committed.entities;
          const step = {
            ...entity,
            pose: {
              ...entity.pose,
              coordinates: entity.pose.coordinates.map((value, index) =>
                index === 0 ? String(BigInt(value) + 1000n) : value,
              ),
            },
          };
          // The real Three.js bridge's applyPatch applies the next contiguous patch and ignores a stale one.
          const patch = {
            fromRevision: committed.revision,
            toRevision: committed.revision + 1n,
            operations: [{ op: "upsert_entity", entity: step }],
            sourceEventIds: [],
            audienceHash: committed.audienceHash,
          };
          const before = adapter.drawn.get(entity.objectId).body.position.x;
          adapter.applyPatch(patch);
          const patchedX = adapter.drawn.get(entity.objectId).body.position.x;
          adapter.applyPatch({ ...patch, operations: [{ op: "upsert_entity", entity }] });
          const offset = (x) => Math.round((x - before) * 1000) / 1000;
          const patched = [
            String(adapter.projection.revision) === String(committed.revision + 1n),
            offset(patchedX),
            offset(adapter.drawn.get(entity.objectId).body.position.x),
          ];
          const cue = {
            kind: "emote",
            objectId: entity.objectId,
            reference: "wave",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            dedupeKey: "cue-1",
          };
          adapter.emitCue(cue);
          adapter.emitCue(cue);
          const body = adapter.drawn.get(entity.objectId).body;
          const result = [
            patched,
            Number(adapter.motions.has(body)),
            adapter.scene.children.filter((child) => child.name === "cue").length,
          ];
          adapter.loadSnapshot(committed);
          return result;
        });
        // One metre east of a 2:1 isometric view is 12.5 px right on screen.
        expect(moved).toEqual([[true, 12.5, 12.5], 0, 1]);
        // §17: the second cue with the same dedupe key is one dropped_cues:duplicate point.
        expect(
          await hall.evaluate(() =>
            globalThis.hallMeasurements
              .points()
              .filter(({ name }) => name === "dropped_cues")
              .map(({ category, value }) => [category, value]),
          ),
        ).toEqual([["duplicate", 1]]);
        // Without reduced motion a move the entity's movement record carries is walked (interpolated)
        // and a move with no movement record, a teleport, is cut (snapped), whatever their lengths.
        const interpolated = await kin.viewer.evaluate(async () => {
          const adapter = globalThis.hallAdapter;
          const committed = globalThis.hallSession.getSnapshot().projection;
          const [entity] = committed.entities;
          const { movements: _movements, ...still } = committed;
          const shifted = (metres, walked = true) => ({
            ...still,
            ...(walked && {
              movements: [{ objectId: entity.objectId, startedAt: committed.simulationTime }],
            }),
            entities: [
              {
                ...entity,
                pose: {
                  ...entity.pose,
                  coordinates: entity.pose.coordinates.map((value, index) =>
                    index === 0 ? String(BigInt(value) + BigInt(metres) * 1000n) : value,
                  ),
                },
              },
              ...committed.entities.slice(1),
            ],
          });
          const body = adapter.drawn.get(entity.objectId).body;
          const start = body.position.x;
          adapter.loadSnapshot(shifted(1));
          const tweening = [Number(adapter.motions.has(body)), body.position.x];
          const motion = adapter.motions.get(body);
          const lights = [...adapter.lights];
          adapter.loadSnapshot(shifted(1));
          const retained = [
            adapter.motions.get(body) === motion,
            adapter.lights.length === lights.length &&
              adapter.lights.every((light, index) => light === lights[index]),
          ];
          // The tween ends on the first frame after its 400 ms; a software-rendered frame can land
          // much later on a busy runner, so wait for that frame rather than a fixed delay.
          const deadline = performance.now() + 10_000;
          while (adapter.motions.has(body) && performance.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 50));
          const settled = body.position.x;
          adapter.loadSnapshot(shifted(21, false));
          const snapped = [Number(adapter.motions.has(body)), body.position.x];
          adapter.loadSnapshot(committed);
          return [start, tweening, settled, snapped, retained];
        });
        const [start, [tweens, during], settled, [snapTweens, snapped], retainedMotionAndLights] =
          interpolated;
        expect(retainedMotionAndLights).toEqual([true, true]);
        expect([tweens, during < settled, settled - start, snapTweens, snapped - start]).toEqual([
          1,
          true,
          12.5,
          0,
          21 * 12.5,
        ]);
        // Context loss falls back to the text path; the committed projection is unchanged.
        const heldBefore = await touch.held();
        const released = () =>
          hall.evaluate(() => {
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
        await hall.evaluate(() => {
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
        await hall.evaluate(() => {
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
        await hall
          .getByText("Canvas unavailable. The complete scene is available below.", { exact: true })
          .waitFor();
        await expect.poll(() => hall.locator("canvas").count()).toBe(0);
        expect([
          await touch.held(),
          await hall.evaluate(() => globalThis.hallSession.getSnapshot().status),
          // Released: the atlas texture is gone, the canvas is detached and the parent's and
          // window's bounds listeners no longer fire.
          await released(),
        ]).toEqual([heldBefore, "ready", [false, false, false]]);
        // The shell reports the text path it shows: arrival status, its announcement and the
        // latest accessibility mode.
        const heldRevision = JSON.parse(heldBefore).scene.revision;
        const reportedMode = () =>
          hall.evaluate(() => [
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
        const socketsBeforeRebuild = touch.sockets.length;
        await hall.evaluate(() => {
          globalThis.hallFailPresent = true;
          globalThis.hallRendererPresentInvoked = false;
        });
        await hall.getByRole("button", { name: "Retry canvas", exact: true }).click();
        await expect
          .poll(() => hall.evaluate(() => globalThis.hallRendererPresentInvoked))
          .toBe(true);
        await hall
          .getByText("Canvas unavailable. The complete scene is available below.", { exact: true })
          .waitFor();
        await expect.poll(reportedMode).toEqual(textMode("assets"));
        expect(await hall.locator("canvas").count()).toBe(0);
        // A4: retry rebuilds the canvas from the retained reducer projection, without another socket.
        // The shell reports the canvas again.
        await hall.evaluate(() => {
          globalThis.hallFailPresent = false;
          globalThis.hallDrawnRevision = undefined;
        });
        await hall.getByRole("button", { name: "Retry canvas", exact: true }).click();
        await expect.poll(() => hall.locator("canvas").count()).toBe(1);
        await expect
          .poll(() => hall.evaluate(() => globalThis.hallDrawnRevision))
          .toBe(heldRevision);
        await expect
          .poll(reportedMode)
          .toEqual([
            `Arrival: scene ready at revision ${heldRevision}.`,
            `World arrival: scene ready at revision ${heldRevision}.`,
            "canvas",
          ]);
        expect([
          await touch.held(),
          touch.sockets.length,
          await hall.evaluate(
            () => globalThis.hallAdapter.renderer.domElement === globalThis.hallCanvas,
          ),
        ]).toEqual([heldBefore, socketsBeforeRebuild, false]);
        // A5: browser error-boundary handling leaves exact PostgreSQL world facts unchanged.
        const errorFacts = () =>
          truth(
            "SELECT jsonb_agg(to_jsonb(state) ORDER BY partition_id)::text FROM clockgrove.partition_states state",
          );
        const beforeError = [await errorFacts(), await commands()];
        // §16 React error boundary: a throwing hall component leaves a focused, announced error
        // screen, not a blank page, recorded only as client_errors:shell; Reload recovers.
        const failingEntity = hall
          .getByRole("region", { name: "Living scene" })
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
        const stopped = hall.getByRole("region", { name: "Fixture World stopped" });
        await stopped.waitFor();
        expect([
          await stopped.getByRole("alert").textContent(),
          await stopped.evaluate((section) => section === document.activeElement),
          await hall.getByRole("region", { name: "Living scene" }).count(),
          await hall.evaluate(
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
        await hall.getByLabel("Local session credential").waitFor();
        expect(new URL(hall.url()).pathname).toBe(routeOf(auth.scope));
        await hall.context().close();
        await expect.poll(async () => (await attachments(auth.scope)).length).toBe(attached);
        // issue 18: a reload mid-conversation reconnects to the durable transcript, with no
        // duplicate message; whatever was streamed is never what is shown.
        await truth(
          `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}' WHERE principal_id='principal-runtime'`,
        );
        const talker = await observe("hall-inspect");
        const history = talker.viewer.getByRole("list", { name: "Conversation history" });
        const openTalk = async () => {
          await talker.viewer
            .getByRole("button", { name: "fixture.keeper", exact: true })
            .press("Enter");
          await talker.viewer.getByRole("button", { name: "Talk", exact: true }).click();
        };
        // The native owner holds the turn after its first streamed delta, so the reload lands
        // mid-turn: the tab's pending message is settled from /v1/runtime/turns/status and resent
        // with the same message ID, which joins the held turn rather than starting another.
        const keeperOwner = async (fields) => {
          const { status, body } = await native.request(
            "/actor-agent",
            { scope: auth.scope, actorId: "fixture.keeper", ...fields },
            "hall-inspect",
          );
          if (status !== 200) throw new Error(JSON.stringify(body));
        };
        await keeperOwner({ op: "fault", phase: "hold:model_running:streaming" });
        await openTalk();
        // issue 108: a send while New conversation is still being created goes to that
        // conversation; it creates no second one. The creation is held until the send is made.
        const sessionsBefore = Number(
          await truth("SELECT count(*) FROM clockgrove.conversation_sessions"),
        );
        const { promise: createGate, resolve: releaseCreate } = Promise.withResolvers();
        await talker.viewer.route(
          "**/v1/runtime/conversations/create",
          async (route) => {
            await createGate;
            await route.continue();
          },
          { times: 1 },
        );
        await talker.viewer.getByRole("button", { name: "New conversation", exact: true }).click();
        await talker.viewer.getByLabel("Message Keeper…", { exact: true }).fill("hello Keeper");
        await talker.viewer.getByRole("button", { name: "Send", exact: true }).click();
        releaseCreate();
        await talker.viewer.getByText("Keeper is replying…").waitFor({ timeout: 60_000 });
        expect(await history.getByText(/Scripted fixture reply/u).count()).toBe(0);
        expect(Number(await truth("SELECT count(*) FROM clockgrove.conversation_sessions"))).toBe(
          sessionsBefore + 1,
        );
        // A newer, empty conversation does not hide the reply in progress after the reload.
        await talker.viewer.getByRole("button", { name: "New conversation", exact: true }).click();
        await expect
          .poll(() => truth("SELECT count(*) FROM clockgrove.conversation_sessions"))
          .toBe(String(sessionsBefore + 2));
        await talker.viewer.reload();
        await talker.viewer.getByLabel("Local session credential").fill("hall-inspect");
        await talker.viewer.getByRole("button", { name: "Sign in", exact: true }).click();
        await openTalk();
        await talker.viewer.getByText(/^Reply in progress/u).waitFor({ timeout: 60_000 });
        await keeperOwner({ op: "fault", phase: null });
        await keeperOwner({ op: "release" });
        await history.getByText(/Scripted fixture reply/u).waitFor({ timeout: 60_000 });
        expect(await history.getByText("hello Keeper").count()).toBe(1);
        expect(await history.getByRole("listitem").count()).toBe(2);
        const pendingSession = await talker.viewer
          .getByRole("region", { name: "Private conversation", exact: true })
          .getByRole("combobox")
          .inputValue();
        // A saved send can survive a reload before the owner has accepted its turn.
        expect(
          await talker.viewer.evaluate(async (sessionId) => {
            const messageId = crypto.randomUUID();
            sessionStorage.setItem(
              `clockgrove.pending-turn.${sessionId}`,
              JSON.stringify({ sessionId, messageId, text: "hello before acceptance" }),
            );
            return globalThis.hallSession.turnStatus(sessionId, messageId);
          }, pendingSession),
        ).toEqual({ refused: "turn_not_found" });
        await talker.viewer.reload();
        await talker.viewer.getByLabel("Local session credential").fill("hall-inspect");
        await talker.viewer.getByRole("button", { name: "Sign in", exact: true }).click();
        await openTalk();
        await history.getByText("hello before acceptance", { exact: true }).waitFor({
          timeout: 60_000,
        });
        expect(await history.getByText("hello before acceptance", { exact: true }).count()).toBe(1);
        expect(await history.getByRole("listitem").count()).toBe(4);
        await talker.viewer.reload();
        await talker.viewer.getByLabel("Local session credential").fill("hall-inspect");
        await talker.viewer.getByRole("button", { name: "Sign in", exact: true }).click();
        await openTalk();
        await history.getByText("hello before acceptance", { exact: true }).waitFor({
          timeout: 60_000,
        });
        expect(await history.getByText("hello before acceptance", { exact: true }).count()).toBe(1);
        expect(await history.getByRole("listitem").count()).toBe(4);
        // The production browser, developer subprocess and fake HTTP adapter share one actor.
        const cli = async (operation, fields) => {
          const { stdout } = await promisify(execFile)(
            process.execPath,
            [
              path.join(root, "scripts/runtime-chat.mjs"),
              operation,
              "--url",
              await native.origin(),
              ...Object.entries({
                tenant: auth.scope.tenantId,
                world: auth.scope.worldId,
                timeline: auth.scope.timelineId,
                space: auth.scope.spaceId,
                ...fields,
              }).flatMap(([name, value]) => [`--${name}`, value]),
            ],
            {
              env: { ...process.env, CLOCKGROVE_SESSION_TOKEN: "hall-inspect" },
              // CLI allows two minutes per request, plus 30 seconds for process cleanup.
              timeout: 150_000,
            },
          );
          return JSON.parse(stdout);
        };
        const post = (route, fields, credential = "hall-inspect") =>
          native.request(route, { version: 1, ...auth.scope, ...fields }, credential);
        const fake = new FakeConversationAdapter(async (route, fields) => {
          const result = await post(route, fields);
          expect(result.status).toBe(200);
          return result.body;
        }, auth.scope);
        const cliSession = await cli("create", {
          actor: "fixture.keeper",
          thread: "cross-adapter",
        });
        const fakeSession = await fake.create("fixture.keeper", "cross-adapter");
        const browserTranscript = (
          await post("/v1/runtime/conversations/read", { sessionId: pendingSession })
        ).body;
        expect(
          [browserTranscript.session, cliSession, fakeSession].map(({ actorId, channel }) => [
            actorId,
            channel,
          ]),
        ).toEqual([
          ["fixture.keeper", "browser"],
          ["fixture.keeper", "cli"],
          ["fixture.keeper", "fake"],
        ]);
        expect(new Set([pendingSession, cliSession.sessionId, fakeSession.sessionId]).size).toBe(3);
        const cliTurn = {
          session: cliSession.sessionId,
          "message-id": "cli-private",
          text: "private CLI note",
        };
        const cliReceipt = await cli("talk", cliTurn);
        expect(await cli("talk", cliTurn)).toEqual(cliReceipt);
        const fakeReceipt = await fake.talk(
          fakeSession.sessionId,
          "fake-private",
          "private fake note",
        );
        expect(await fake.talk(fakeSession.sessionId, "fake-private", "private fake note")).toEqual(
          fakeReceipt,
        );
        for (const receipt of [cliReceipt, fakeReceipt])
          expect([receipt.type, receipt.reply.authorId, receipt.turn.turn]).toEqual([
            "private_caretaker_talk",
            "fixture.keeper",
            1,
          ]);
        const said = await cli("say", {
          actor: "fixture.keeper",
          "message-id": "cli-public",
          text: "public CLI note",
        });
        const fakeSaid = await fake.say(
          "fixture.keeper",
          "cross-adapter",
          "fake-public",
          "public fake note",
        );
        for (const receipt of [said, fakeSaid])
          expect([receipt.type, receipt.speech.speakerId, receipt.speech.text]).toEqual([
            "public_say",
            "fixture.keeper",
            "Chitters aloud (scripted fixture line).",
          ]);
        const reply = "Scripted fixture reply: you have said 1 thing to me in this conversation.";
        const cliTranscript = await cli("read", { session: cliSession.sessionId });
        const fakeTranscript = (
          await post("/v1/runtime/conversations/read", { sessionId: fakeSession.sessionId })
        ).body;
        expect(
          [cliTranscript, fakeTranscript].map(({ messages, turns }) => [
            messages.map(({ text }) => text),
            turns.map(({ turn }) => turn),
          ]),
        ).toEqual([
          [["private CLI note", reply], [1]],
          [["private fake note", reply], [1]],
        ]);
        expect(
          (await post("/v1/runtime/conversations/read", { sessionId: pendingSession })).body,
        ).toEqual(browserTranscript);
        await truth(
          `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}' WHERE principal_id='principal-outsider'`,
        );
        for (const sessionId of [pendingSession, cliSession.sessionId, fakeSession.sessionId]) {
          expect(
            (await post("/v1/runtime/conversations/read", { sessionId }, "outsider-session-token"))
              .status,
          ).toBe(404);
          expect(
            (
              await post(
                "/v1/runtime/talk",
                { sessionId, messageId: "foreign", text: "foreign member" },
                "outsider-session-token",
              )
            ).status,
          ).toBe(404);
        }
        await truth(
          `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}' WHERE principal_id='principal-outsider'`,
        );
        // issue 19: this member holds no world-command grant, so Keeper's proposal is refused
        // before the world with a visible reason, and no command receipt is added.
        const receiptsBefore = await truth("SELECT count(*) FROM clockgrove.command_receipts");
        await talker.viewer
          .getByLabel("Message Keeper…", { exact: true })
          .fill("fixture:call world.command resource.offer");
        await talker.viewer.getByRole("button", { name: "Send", exact: true }).click();
        await talker.viewer
          .getByText(/refused: Refused before the world: /u)
          .waitFor({ timeout: 60_000 });
        expect(await truth("SELECT count(*) FROM clockgrove.command_receipts")).toBe(
          receiptsBefore,
        );
        // With the world-command grant, the closed world refuses an unbacked offer through the
        // ordinary Journal. The member opens Why from the persisted refusal line, which
        // survives a reload.
        await truth(
          `UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe','runtime:world-command','runtime:world-inspect'] WHERE principal_id='principal-runtime'`,
        );
        // A widened audience resnapshots the tab and closes the rail, so the member reopens it.
        await talker.viewer.reload();
        await talker.viewer.getByLabel("Local session credential").fill("hall-inspect");
        await talker.viewer.getByRole("button", { name: "Sign in", exact: true }).click();
        await openTalk();
        await talker.viewer
          .getByLabel("Message Keeper…", { exact: true })
          .fill("fixture:offer fixture.water-bowl water");
        await talker.viewer.getByRole("button", { name: "Send", exact: true }).click();
        await history
          .getByText("refused: World command refused: precondition_failed", { exact: false })
          .waitFor({ timeout: 60_000 });
        expect(await truth("SELECT count(*) FROM clockgrove.command_receipts")).toBe(
          String(Number(receiptsBefore) + 1),
        );
        await talker.viewer.reload();
        await talker.viewer.getByLabel("Local session credential").fill("hall-inspect");
        await talker.viewer.getByRole("button", { name: "Sign in", exact: true }).click();
        await openTalk();
        await history
          .getByText("refused: World command refused: precondition_failed", { exact: false })
          .waitFor({ timeout: 60_000 });
        await history.getByRole("button", { name: "Why?", exact: true }).last().click();
        await talker.viewer
          .getByRole("region", { name: "Recorded Why", exact: true })
          .waitFor({ timeout: 60_000 });
        await truth(
          `UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe'] WHERE principal_id='principal-runtime'`,
        );
        await talker.viewer.context().close();
        // A narrowed grant forces a snapshot; nothing of the prior audience stays in memory or DOM.
        await truth(
          `UPDATE clockgrove.world_memberships SET privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}' WHERE principal_id='principal-runtime'`,
        );
        await commit({
          ...advanceCommand(world, "command-hall-audience", 0n, null),
          type: "world.weather.set",
          payload: { schemaVersion: 2, rainIntensity: 3000 },
        });
        for (const target of [kin, stranger])
          await target.viewer.getByText("Rain intensity: 3000", { exact: true }).waitFor();
        expect([
          await kin.memories().count(),
          (await kin.held()).includes("scripted:"),
          kin.frames.at(-1).includes('"type":"snapshot"'),
        ]).toEqual([0, false, true]);
        // issue 21: once PostgreSQL's weather is dry the puddles clear, and once its clock passes
        // 06:00 the lights go out; when it rains again by day, puddles form with the lights off.
        // The text path says the same.
        const kinScene = kin.viewer.getByRole("region", { name: "Living scene" });
        await commit({
          ...advanceCommand(world, "command-hall-dry", 0n, null),
          type: "world.weather.set",
          payload: { schemaVersion: 2, rainIntensity: 0 },
        });
        await kinScene.getByText("Puddles: none", { exact: true }).waitFor();
        await expect.poll(() => shownRoles(kin.viewer)).toBe("lantern,window");
        const night = BigInt((await durable()).split("|")[1]);
        const daybreak = night - (night % 86_400_000n) + 25_200_000n;
        await commit(advanceCommand(world, "command-hall-daybreak", daybreak, null));
        expect((await durable()).split("|")[1]).toBe(daybreak.toString());
        await kinScene.getByText("Lights: off", { exact: true }).waitFor();
        await expect.poll(() => shownRoles(kin.viewer)).toBe("");
        await commit({
          ...advanceCommand(world, "command-hall-rain-again", 0n, null),
          type: "world.weather.set",
          payload: { schemaVersion: 2, rainIntensity: 3000 },
        });
        await kinScene
          .getByText(`Puddles: ${(await puddleSites()).length}`, { exact: true })
          .waitFor();
        await expect.poll(() => shownRoles(kin.viewer)).toBe("puddle");

        // issue 816: viewing nested regions and following Keeper is a read through the one scene
        // socket; only the typed movement command moves him, and every disposition is shown.
        const living = kin.viewer.getByRole("region", { name: "Living scene" });
        const places = living.getByRole("navigation", { name: "Places" });
        const notice = places.getByRole("status");
        const keeper = living.getByRole("button", { name: "fixture.keeper", exact: true });
        const navigationAuth = livingHallAuthentication(provisioned);
        worker = new RuntimeWorker(navigationAuth.authenticator, bindings, observerLogger);
        const facts = async () => [await durable(), await commands()];
        const sceneSockets = () =>
          kin.sockets.filter((socket) => new URL(socket.url()).pathname === "/v1/projection");
        const rendered = () =>
          kin.viewer.evaluate(() => [
            globalThis.hallRendererPresentInvoked,
            globalThis.hallDrawnRevision ?? null,
          ]);
        // Each click is a read: no world fact, scene socket or renderer call changes.
        const view = async (place, expected) => {
          const before = await facts();
          const socketsBefore = sceneSockets();
          await kin.viewer.evaluate(() => {
            globalThis.hallRendererPresentInvoked = false;
          });
          const drawn = (await rendered())[1];
          await places.getByRole("button", { name: `View ${place}`, exact: true }).click();
          await expect.poll(() => notice.textContent()).toBe(expected);
          expect(await facts()).toEqual(before);
          expect(sceneSockets()).toEqual(socketsBefore);
          expect(socketsBefore.map((socket) => socket.isClosed())).toEqual([false]);
          expect(await rendered()).toEqual([false, drawn]);
        };
        const cleared = async () => {
          expect(await keeper.getAttribute("aria-pressed")).toBe("false");
          expect(
            await kin.viewer.evaluate(() => {
              const session = globalThis.hallSession;
              return [
                session.getSelectionSnapshot(),
                session.queries
                  .getQueryCache()
                  .findAll({ queryKey: ["living-scene", "entity"] })
                  .filter((query) => query.state.data !== undefined).length,
              ];
            }),
          ).toEqual([{ objectId: undefined, status: "none", value: undefined }, 0]);
          expect(
            await kin.viewer.getByRole("region", { name: "Entity rail" }).locator("dl").count(),
          ).toBe(0);
        };
        expect(await places.getByRole("button").allTextContents()).toEqual([
          `View ${auth.scope.spaceId}`,
          ...[
            "cedar-area",
            "den",
            "garden",
            "hall-neighborhood",
            "living-hall",
            "porch",
            "snack-house",
            "street-buffer",
          ].map((region) => `View ${region}`),
        ]);
        // issue 20: Keeper, standing on the trash can his food routine targets, plays the eat strip.
        // Since the dry spell above, Companion and the kit have left shelter for food.
        await expect
          .poll(() => activity(kin.viewer))
          .toEqual([
            ["companion/eat", "seek-food", null],
            ["dependent/eat", "seek-food", "completed"],
            ["keeper/eat", "seek-food", null],
          ]);
        await keeper.click();
        await view(
          "snack-house",
          `fixture.keeper is not within snack-house; the view stayed on ${auth.scope.spaceId}.`,
        );
        expect(await keeper.getAttribute("aria-pressed")).toBe("true");
        await commit({
          ...advanceCommand(
            world,
            "command-hall-follow",
            0n,
            BigInt((await durable()).split("|")[0]),
          ),
          type: "movement.start",
          payload: {
            schemaVersion: 1,
            objectId: "fixture.keeper",
            destination: {
              kind: "pose",
              pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [33000n, 13000n] },
            },
            unitsPerSecond: 1000n,
          },
        });
        await living.getByText(/^ Identity: fixture\.keeper;.*position: 33000, 13000$/u).waitFor();
        // issue 20: moved off the trash can his food routine targets, Keeper forages (sniffs).
        await expect
          .poll(() => activity(kin.viewer))
          .toEqual([
            ["companion/eat", "seek-food", null],
            ["dependent/eat", "seek-food", "completed"],
            ["keeper/sniff", "seek-food", "completed"],
          ]);
        // issue 21: Keeper moved while the committed rain still falls, and the puddles still lie.
        expect([
          await living.getByText("Rain intensity: 3000", { exact: true }).count(),
          await shownRoles(kin.viewer),
        ]).toEqual([1, "puddle"]);
        await view("snack-house", "Followed fixture.keeper to snack-house.");
        expect([
          await keeper.getAttribute("aria-pressed"),
          await places.getByText("Viewing: snack-house").count(),
        ]).toEqual(["true", 1]);
        await view(
          "living-hall",
          "fixture.keeper is not within living-hall; the view stayed on snack-house.",
        );
        // Refusals the hall's topology cannot produce here are the runtime's own answers, replayed.
        for (const [disposition, place, expected] of [
          ["target_hidden", "den", "The selected entity is hidden in den. Selection cleared."],
          ["unavailable", "porch", "porch is unavailable. Selection cleared."],
        ]) {
          await kin.viewer.route("**/v1/runtime/viewed-space", (route) =>
            route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ requestId: "replayed", disposition, selectedEntityId: null }),
            }),
          );
          await keeper.click();
          await view(place, expected);
          await cleared();
          await kin.viewer.unroute("**/v1/runtime/viewed-space");
        }
        // A server failure decided nothing: the selection stays and the notice says it failed.
        await kin.viewer.route("**/v1/runtime/viewed-space", (route) =>
          route.fulfill({ status: 503, contentType: "application/json", body: "{}" }),
        );
        await keeper.click();
        await view("den", "The request to view den failed; nothing changed.");
        expect(await keeper.getAttribute("aria-pressed")).toBe("true");
        await kin.viewer.unroute("**/v1/runtime/viewed-space");
        navigationAuth.revoke();
        await view("garden", "Viewing garden is not permitted. Selection cleared.");
        await cleared();
        // One scene socket was ever opened, and it is still the one open; Vite's HMR socket is not one.
        const scenes = sceneSockets();
        expect([scenes.length, scenes.filter((socket) => !socket.isClosed()).length]).toEqual([
          1, 1,
        ]);
        navigationAuth.grant("runtime:world-observe");
        // S1: an observer before the event and an observer after it converge on the same view.
        const beforeLateObserver = (await durable()).split("|")[0];
        await commit({
          ...weather,
          commandId: "browser-late-observer",
          payload: { schemaVersion: 2, rainIntensity: 5000 },
        });
        const afterLateObserver = (await durable()).split("|")[0];
        expect(BigInt(afterLateObserver)).toBeGreaterThan(BigInt(beforeLateObserver));
        const lateObserver = await observe("outsider-session-token");
        for (const viewer of [kin.viewer, lateObserver.viewer]) {
          await viewer
            .getByText(`Canonical revision: ${afterLateObserver}`, { exact: true })
            .waitFor();
          await viewer.getByText("Rain intensity: 5000", { exact: true }).waitFor();
        }
        await expect
          .poll(async () => JSON.parse(await kin.held()).scene.revision)
          .toBe(afterLateObserver);
        expect(JSON.parse(await lateObserver.held()).scene).toEqual(
          JSON.parse(await kin.held()).scene,
        );
        expect(JSON.parse(await lateObserver.held()).scene.weather.rainIntensity).toBe(5000);
        expect(JSON.parse(await lateObserver.held()).scene.revision).toBe(afterLateObserver);
        await lateObserver.viewer.context().close();
        // S5: pause, resume and speed changes are transitions in the browser HUD.
        const clock = kin.viewer.getByRole("region", { name: "World clock", exact: true });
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
          await commit({ ...resume, commandId: `browser-clock-${state}-${speed}`, type, payload });
          await commit({ ...weather, commandId: `browser-clock-notify-${state}-${speed}` });
          await clock.getByText(state, { exact: true }).waitFor();
          await clock.getByText(speed, { exact: true }).waitFor();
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
  360_000,
);
