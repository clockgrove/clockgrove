import { loopbackTransport, type SceneProjection, SceneProjectionClient } from "@clockgrove/client";
import { expect, it } from "vitest";
import { createInMemoryWorldHost, seedGenesis } from "../src/index.js";
import { advance, hall, ports, rain, SECTION_EPOCH } from "./scenario/harness.js";

it("projects committed host commands and clock advances through the unchanged scene client", async () => {
  const { artifact, source } = await hall({
    edit({ manifest, docs }) {
      (manifest.components as unknown[]).push({ type: "clockgrove.conversation-mode", version: 1 });
      const keeper = docs["archetypes/keeper.json"] as { components: Record<string, unknown> };
      keeper.components["clockgrove.conversation-mode"] = {
        type: "clockgrove.conversation-mode",
        version: 1,
        state: { mode: "cognitive" },
      };
    },
  });
  const seeded = await seedGenesis({ artifact, source }, ports);
  if (!seeded.ok) throw new Error("fixture must seed");
  const host = await createInMemoryWorldHost(
    { artifact, source, genesis: seeded.value.bundle },
    ports,
  );
  const initial = await host.snapshot();
  const scope = {
    tenantId: initial.state.tenantId,
    worldId: initial.state.worldId,
    timelineId: initial.state.timelineId,
    spaceId: initial.state.entities[0]!.spaceId,
  };
  let projection: SceneProjection | undefined;
  let status = "";
  const client = new SceneProjectionClient(
    scope,
    () => loopbackTransport(host, scope),
    (next, _scene, value) => {
      status = next;
      projection = value;
    },
  );
  try {
    await client.connect();
    await expect.poll(() => projection?.revision).toBe(initial.state.revision);
    expect(projection!.entities).toEqual(
      initial.state.entities
        .filter((entity) => entity.spaceId === scope.spaceId)
        .map((entity) => ({
          objectId: entity.objectId,
          archetypeId: entity.archetypeId,
          pose: {
            frameId: entity.pose.frameId,
            frameVersion: entity.pose.frameVersion,
            coordinates: entity.pose.coordinates.map(String),
          },
          presentation: { kind: "placeholder", label: entity.objectId },
        })),
    );
    expect(projection).not.toHaveProperty("privateCognition");
    expect(projection!.interactions.filter((card) => card.mode === "cognitive")).not.toHaveLength(
      0,
    );
    expect(
      projection!.interactions.flatMap((card) => card.actions).map((action) => action.kind),
    ).not.toContain("talk");
    expect(() => host.observe(scope, { projection() {}, ended() {} })).toThrow("already");
    const environment = {
      phase: "day",
      lightBand: "bright",
      temperatureBand: "mild",
      dayLengthMs: "86400000",
      timeOfDayMs: "100000",
    };
    await host.step(rain("rain", 3000));
    expect(projection!.weather).toEqual({ rainIntensity: 3000, environment });
    await host.step({ kind: "retry", key: "retry", of: "rain" });
    await host.step(rain("after-retry", 1000));
    expect(projection!.weather).toEqual({ rainIntensity: 1000, environment });
    expect(projection!.revision).toBe((await host.snapshot()).state.revision);
    await host.step({ kind: "restart", key: "restart" });
    await host.step(rain("after-restart", 3000));
    expect(projection!.weather).toEqual({ rainIntensity: 3000, environment });
    expect(projection!.revision).toBe((await host.snapshot()).state.revision);
    await host.step(advance("clock", SECTION_EPOCH + 120000n, "fast-forward"));
    expect(projection!.simulationTime).toBe(SECTION_EPOCH + 120000n);
    const committed = await host.snapshot();
    expect(projection!.revision).toBe(committed.state.revision);
    expect(projection!.pack).toEqual({ id: artifact.packId, version: artifact.version });
    (projection!.weather as { rainIntensity: number }).rainIntensity = 9999;
    expect((await host.snapshot()).state.weather.rainIntensity).toBe(3000);
    client.disconnect();
    let observed: SceneProjection | undefined;
    const release = host.observe(scope, {
      projection(value) {
        if (observed) throw new Error("observer broke");
        observed = value;
      },
      ended() {},
    });
    await host.step(rain("observer-failure", 2000));
    release();
    expect(observed!.weather.rainIntensity).toBe(3000);
    expect((await host.snapshot()).state.weather.rainIntensity).toBe(2000);
    await host.step(rain("still-usable", 1000));
    expect((await host.snapshot()).state.weather.rainIntensity).toBe(1000);
    expect(() =>
      host.observe(
        { ...scope, spaceId: "missing" as typeof scope.spaceId },
        { projection() {}, ended() {} },
      ),
    ).toThrow("space");
    let ended = 0;
    let reason: string | undefined;
    const finalClient = new SceneProjectionClient(
      scope,
      () =>
        loopbackTransport(
          {
            observe(scope, listener) {
              return host.observe(scope, {
                projection: listener.projection,
                ended(value) {
                  ended++;
                  reason = value;
                  listener.ended(value);
                },
              });
            },
          },
          scope,
        ),
      (next, _scene, value) => {
        status = next;
        projection = value;
      },
    );
    await finalClient.connect();
    await expect.poll(() => status).toBe("ready");
    await host.finish();
    expect(ended).toBe(1);
    expect(reason).toBe("completed");
    expect(status).toBe("ready");
    expect(projection!.weather).toEqual({
      rainIntensity: 1000,
      environment: { ...environment, timeOfDayMs: "220000" },
    });
    finalClient.disconnect();
  } finally {
    client.disconnect();
  }
});
