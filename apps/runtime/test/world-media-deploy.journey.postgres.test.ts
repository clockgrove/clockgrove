// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 18
// test-claim: Deployment caps private containers and slot jobs survive slow admission or a late reply without repeating a drawing.

import { randomUUID } from "node:crypto";
import { paintingScene } from "@clockgrove/contracts";
import { expect, it } from "vitest";
// @ts-expect-error -- the deployment catalog is a Node module.
import { declaredSecrets } from "../../../infra/check-configuration.mjs";
import { deployedFactory, localFactory } from "../../../infra/media-factory.js";
// @ts-expect-error -- the deploy runs directly in Node.
import { bindFactory, factoryDeployment } from "../../../scripts/ci/media-factory-deploy.mjs";
import { containerFactory, type FactoryState, mediaSlot } from "../src/media-container.js";
import type { RuntimeScope } from "../src/types.js";
import { type WorldMedia, worldTurn } from "../src/world-media.js";
import { worldMediaStore } from "../src/world-media-store.js";
import { holdMediaTime } from "./media-time.js";
import { art, recordedFactory } from "./recorded-factory.js";
import { withClient } from "./world-fixture.js";
import { enablePreviewInspection } from "./world-owner/authoring.js";
import { forkAsFixtureMember } from "./world-owner/fork.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("plans private slots and settles a painting after the caller disconnects", async () => {
  const { factory, inputs } = recordedFactory({
    clips: true,
    readings: [art.readings.board, art.readings.cave, art.readings.cave],
  });
  const { paid } = factory.mediaFactory;
  const key = randomUUID();
  const files = { "ink.png": "YWJj" };
  const config = { mediaFactory: deployedFactory.parse({ maxInstances: 3, paid, files }) };
  // Making is configured only through mediaFactory. Uploads cannot provision making slots.
  expect(await factoryDeployment({ playerMedia: {} }, { secrets: [] }, {})).toBeUndefined();
  expect(() => deployedFactory.parse({ maxInstances: 0 })).toThrow();
  const noLook = {
    pictureLookDigest: "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b",
    thingIds: [],
  };
  expect(await localFactory("{}", undefined)).toEqual(noLook);
  await expect(localFactory(JSON.stringify({ paid }), undefined)).rejects.toThrow(/VERCEL/);
  await expect(factoryDeployment(config, { secrets: [] }, {})).rejects.toThrow(/VERCEL/);
  expect(declaredSecrets(config).VERCEL_AI_GATEWAY_API_KEY).toBe("runtime/model-gateway");
  expect(declaredSecrets({ mediaFactory: { maxInstances: 1 } })).not.toHaveProperty(
    "VERCEL_AI_GATEWAY_API_KEY",
  );
  const deployment = await factoryDeployment(
    config,
    { secrets: [{ name: "VERCEL_AI_GATEWAY_API_KEY", consumer: "runtime/model-gateway" }] },
    { VERCEL_AI_GATEWAY_API_KEY: key },
  );
  const worker = { migrations: [], durable_objects: { bindings: [] }, vars: { WORLD_MEDIA: "" } };
  bindFactory(worker, deployment, "registry.cloudflare.com/account/world-media:content");
  expect(deployment.plan).toMatchObject({ maxInstances: 3, paid: true });
  expect(JSON.stringify(worker)).not.toContain(key);
  expect(worker).toMatchObject({
    migrations: [{ tag: "world-media", new_sqlite_classes: ["MediaFactoryDO"] }],
    durable_objects: { bindings: [{ name: "MEDIA_CONTAINERS", class_name: "MediaFactoryDO" }] },
    containers: [
      {
        max_instances: 3,
        image: "registry.cloudflare.com/account/world-media:content",
        class_name: "MediaFactoryDO",
      },
    ],
  });
  const digest = deployment.plan.digest;
  expect(digest).toMatch(/^[a-f0-9]{64}$/u);
  expect(JSON.parse(worker.vars.WORLD_MEDIA)).toEqual({
    maxInstances: 3,
    paid,
    digest,
    ...noLook,
  });
  await runNativeWorldOwnerJourney("fixture/reference", async (owner) => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const retained: Promise<unknown>[] = [];
    const events: unknown[] = [];
    const draw = Promise.withResolvers<void>();
    const sound = Promise.withResolvers<void>();
    const admission = Promise.withResolvers<void>();
    const inserting = Promise.withResolvers<void>();
    const state: FactoryState = {
      retain: (work) => retained.push(work),
      container: {
        running: false,
        start(options) {
          events.push(options);
          this.running = true;
        },
        async destroy() {
          this.running = false;
        },
        async setInactivityTimeout(ms) {
          events.push(ms);
        },
        getTcpPort(port) {
          events.push(port);
          return {
            async fetch(url, init) {
              events.push(url);
              if (url.endsWith("/ready")) return new Response(null, { status: 204 });
              if (url.endsWith("/draw") || url.endsWith("/sound")) {
                const picture = url.endsWith("/draw");
                await (picture ? draw : sound).promise;
                const bytes = await factory.mediaCommand(
                  picture ? "draw" : "sound",
                  Buffer.from(String(init?.body)),
                  {
                    signal: new AbortController().signal,
                  },
                );
                return new Response(new Uint8Array(bytes));
              }
              started.resolve();
              expect(JSON.parse(String(init?.body)).files).toEqual(files);
              await release.promise;
              const bytes = await factory.mediaCommand("paint", Buffer.from(String(init?.body)), {
                gatewayKey: key,
                signal: new AbortController().signal,
              });
              return new Response(new Uint8Array(bytes));
            },
          };
        },
      },
    };
    const fetch = mediaSlot(
      state,
      key,
      (scope) => {
        const store = worldMediaStore(
          (run) => withClient(owner.fixture.environment, run),
          scope,
          paid.allowanceMicrousd,
        );
        const begin = store.beginTurn;
        store.beginTurn = async (...args) => {
          inserting.resolve();
          await admission.promise;
          return begin(...args);
        };
        return store;
      },
      {
        async get(path) {
          return path === "factory/" + digest + ".json"
            ? { arrayBuffer: async () => new TextEncoder().encode(deployment.assets).buffer }
            : null;
        },
      },
    );
    expect(events).toEqual([]);
    const answer = art.cave[0];
    const job = {
      scope: owner.scope as RuntimeScope,
      request: {
        holder: "alice",
        medium: "picture",
        moment: "cave",
        limitMicrousd: paid.limitMicrousd,
        automatic: false,
        shelf: {
          readerModel: "google/gemini-3-flash",
          scene: paintingScene(answer)!,
          personal: false,
          things: [] as string[],
          personas: [] as string[],
        },
      },
      input:
        JSON.stringify({ answer, digest, making: paid.making, limitMicrousd: paid.limitMicrousd }) +
        "\n",
    } as const;
    const charge = () =>
      owner.sql("SELECT charged_microusd FROM clockgrove.rerun_budgets WHERE purpose='media'");
    const caller = containerFactory(() => ({
      async fetch(request) {
        void fetch(request);
        await started.promise;
        throw new Error("disconnected");
      },
    }));
    try {
      await expect(caller.dispatch(job)).rejects.toThrow("disconnected");
      expect(await charge()).toBe("100000");
      expect(retained).toHaveLength(1);
    } finally {
      release.resolve();
    }
    await Promise.all(retained);
    expect(await charge()).toBe("44000");
    const collected = await containerFactory(() => ({ fetch })).dispatch(job);
    expect(collected.result.status).toBe("kept");
    if (!("frame" in collected.result)) throw new Error("missing painting");
    const frame = Buffer.from(collected.result.frame);
    expect(JSON.parse(frame.subarray(0, frame.indexOf(10)).toString())).toMatchObject({
      painted: true,
      spentMicrousd: 44000,
    });
    expect(events).toEqual([
      {
        entrypoint: ["node", "/clockgrove/apps/media-factory/container.mjs"],
        enableInternet: true,
        env: { AI_GATEWAY_API_KEY: key },
      },
      300000,
      8080,
      "http://factory/ready",
      "http://factory/paint",
    ]);
    const next = await containerFactory(() => ({ fetch })).dispatch({
      ...job,
      request: { ...job.request, moment: "next" },
    });
    expect(next.result.status).toBe("made");
    expect(inputs.at(-1)?.qualifiedReader).toBe("google/gemini-3-flash");
    expect(await charge()).toBe("86000");

    // Only the slot can retain work beyond the lifetime of an HTTP turn.
    await enablePreviewInspection(owner);
    const branch = await forkAsFixtureMember(owner, "late-drawing");
    const scope = { ...job.scope, timelineId: branch.branchTimelineId } as RuntimeScope;
    const holder = await owner.sql(`SELECT json_build_array(principal_id,persona_id)::text
      FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'
        AND timeline_id='${owner.scope.timelineId}' LIMIT 1`);
    const media: WorldMedia = {
      ...containerFactory(() => ({ fetch })),
      settings: factory.mediaFactory,
      store: () => worldMediaStore((run) => withClient(owner.fixture.environment, run), scope, 0),
      retain() {
        throw new Error("HTTP worker cannot own the job");
      },
    };
    const turn = {
      scope,
      holder,
      answer,
      automatic: false,
      presents: "pictures" as const,
      grant: async () => ({ allowed: ["picture"] as const, granted: ["picture"] as const }),
      story: async () => undefined,
    };
    const pending = await worldTurn(media, turn, "pictures");
    expect(pending.clip).toMatch(/^turn-/u);
    const collect = () => worldTurn(media, { ...turn, clip: pending.clip! }, "radio");
    expect((await collect()).clip).toBe(pending.clip);
    await inserting.promise;
    admission.resolve();
    draw.resolve();
    await Promise.all(retained);
    expect((await collect()).content.at(-1)?.type).toBe("image");
    // Exercise the cached picture beside a still-running clip. Only a delivery
    // receipt may run in the HTTP worker. The slot owns both commands and storage.
    const allowed = ["picture", "ambient_sound"] as const;
    const both = {
      ...turn,
      presents: "both" as const,
      grant: async () => ({ allowed, granted: allowed }),
    };
    const callerMedia = { ...media, retain: <T>(start: () => Promise<T>) => start() };
    const clock = holdMediaTime();
    const picture = Promise.withResolvers<void>();
    const retain = state.retain;
    state.retain = (work) => {
      retain(work);
      void work.then((part: unknown) => {
        if (part && typeof part === "object" && "form" in part && part.form === "pictures")
          picture.resolve();
      });
    };
    const answering = worldTurn(callerMedia, both, "both");
    await picture.promise;
    clock.expire();
    const mixed = await answering;
    state.retain = retain;
    clock.restore();
    expect(mixed.clip).toMatch(/^turn-/u);
    expect(mixed.content.at(-2)?.type).toBe("image");
    sound.resolve();
    await Promise.all(retained);
    const collectedSound = await worldTurn(media, { ...both, clip: mixed.clip! }, "radio");
    expect(collectedSound.content.map((part) => part.type)).toEqual(["text", "audio"]);
    // Even a cached result needs a shelf if the reply misses the caller's deadline.
    const reply = Promise.withResolvers<void>();
    const delayed = containerFactory(() => ({
      async fetch(request) {
        const response = await fetch(request);
        await reply.promise;
        return response;
      },
    }));
    const missed = await worldTurn({ ...media, ...delayed }, turn, "pictures");
    reply.resolve();
    expect(missed.clip).toMatch(/^turn-/u);
    await Promise.all(retained);
    const saved = await worldTurn(media, { ...turn, clip: missed.clip! }, "radio");
    expect(saved.content).toEqual((await collect()).content);
    expect(events.filter((event) => event === "http://factory/draw")).toHaveLength(1);
    const store = media.store(scope);
    expect(await store.beginTurn(scope.timelineId, holder, "lost", [])).toBe(true);
    await owner.sql(
      "UPDATE clockgrove.turn_media SET expires_at=now()+interval '7 minutes' WHERE clip='lost'",
    );
    expect(await store.collectTurn(scope.timelineId, holder, "lost")).toBeUndefined();
    expect(await store.beginTurn(scope.timelineId, '["missing","missing"]', "refused", [])).toBe(
      false,
    );
  });
});
