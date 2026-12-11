import type { ObjectId } from "@clockgrove/contracts";
import { createWorldState, type WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { resolveAudience } from "../src/perception/resolver.js";
import { executeWorldKernel } from "../src/world.js";
import { weatherInput } from "./environment.scenario.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

it("a declared rain threshold hides an exposed target while shared shelter preserves the senses", async () => {
  const fixture = await spatialFixture([
    mover("target", [0n, 0n]),
    mover("observer", [3000n, 0n]),
    mover("roof", [0n, 0n], { shelter: { rainProtection: 10000, coverRadius: 4000n } }),
  ]);
  const clear = createWorldState({ ...fixture.partition.state, weather: { rainIntensity: 0 } });
  const policy = {
    version: 3,
    modalities: ["sight", "sound", "smell"].map((modality) => ({ modality, range: 5000 })),
    attention: [],
    occlusions: [],
    access: [],
    subscribers: [],
    viewers: [],
    weatherRanges: ["sight", "sound", "smell"].map((modality) => ({
      modality,
      rainIntensity: 8000,
      range: 2000,
    })),
  };
  const visible = (state: WorldState, modality: string, declaration: unknown = policy) => {
    const result = resolveAudience(
      {
        version: 1,
        type: "object.created",
        eventId: "target-created",
        modality,
        sourceRevision: state.revision,
        spaceId: "zone",
        actorId: null,
        targetId: "target",
        regionIds: [],
      },
      state,
      declaration,
    );
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.value.reasons.find((reason) => reason.observerId === "observer")?.code;
  };
  const command = weatherInput(
    { template: fixture, state: clear, schedules: fixture.schedules },
    "heavy-rain",
    10000,
  );
  const outcome = executeWorldKernel(command, { mode: "test" });
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  const rain = outcome.result.state;
  expect(rain.weather.rainIntensity).toBe(10000);
  const sheltered = createWorldState({
    ...rain,
    entities: rain.entities.map((entity) =>
      entity.objectId === "roof" ? entity : { ...entity, locationId: "roof" as ObjectId },
    ),
  });
  const observerOnly = createWorldState({
    ...rain,
    entities: rain.entities.map((entity) =>
      entity.objectId === "observer" ? { ...entity, locationId: "roof" as ObjectId } : entity,
    ),
  });
  const { weatherRanges: _, ...ordinary } = policy;
  for (const modality of ["sight", "sound", "smell"]) {
    expect(visible(clear, modality)).toBe("space-contents");
    expect(visible(rain, modality)).toBe("modality-range");
    expect(visible(observerOnly, modality)).toBe("modality-range");
    expect(visible(sheltered, modality)).toBe("space-contents");
    expect(visible(rain, modality, ordinary)).toBe("space-contents");
  }
});
