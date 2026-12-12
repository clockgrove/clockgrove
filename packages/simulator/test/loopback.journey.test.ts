import { loopbackTransport, type SceneProjection, SceneProjectionClient } from "@clockgrove/client";
import { expect, it } from "vitest";
import { createInMemoryWorldHost, seedGenesis } from "../src/index.js";
import { advance, hall, ports, rain, SECTION_EPOCH } from "./scenario/harness.js";

it("projects committed host commands and clock advances through the unchanged scene client", async () => {
  const { artifact, source } = await hall();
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
  const client = new SceneProjectionClient(
    scope,
    () => loopbackTransport(host, scope),
    (_status, _scene, value) => {
      if (value) projection = value;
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
    expect(() => host.observe(scope, { projection() {}, ended() {} })).toThrow("already");
    await host.step(rain("rain", 3000));
    expect(projection!.weather).toEqual({ rainIntensity: 3000 });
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
    host.observe(scope, {
      projection() {},
      ended() {
        ended++;
      },
    });
    await host.finish();
    expect(ended).toBe(1);
  } finally {
    client.disconnect();
  }
});
