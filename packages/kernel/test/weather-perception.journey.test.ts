// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.2
// test-claim: Declared rain thresholds narrow sight, sound and smell for exposed targets while
//   shared shelter preserves perception
import type { ObjectId } from "@clockgrove/contracts";
import { createWorldState, fixedPoint, type WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { worldPerceptions } from "../src/cognition/perceptions.js";
import { resolveAudience } from "../src/perception/resolver.js";
import { executeWorldKernel } from "../src/world.js";
import { advanceInput, type EnvironmentWorld, weatherInput } from "./environment.scenario.js";
import { COINCIDE_SPEC, lifeChain, lifeWorld } from "./lifecycle.scenario.js";
import { movementInput, mover, spatialFixture } from "./spatial.scenario.js";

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
      {
        anchor: {
          observerId: "visitor",
          spaceId: "zone",
          pose: state.entities.find((entity) => entity.objectId === "observer")!.pose,
        },
      },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    if (state === sheltered || state === overlapping) {
      for (const observerId of ["observer", "visitor"]) {
        expect(
          result.value.perceptions.find((item) => item.observerId === observerId),
        ).toMatchObject({
          modality,
          detailLevel: "full",
        });
      }
    }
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
  const overlapping = createWorldState({
    ...sheltered,
    entities: [
      mover("awning", [3000n, 0n], { shelter: { rainProtection: 1000, coverRadius: 1000n } }),
      ...sheltered.entities,
    ],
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
    expect(visible(overlapping, modality)).toBe("space-contents");
    expect(visible(rain, modality, ordinary)).toBe("space-contents");
  }
});

it("perceives death from moving witnesses' positions at death, excluding witnesses who have left sight", async () => {
  const base = await lifeWorld(COINCIDE_SPEC);
  const resident = base.state.entities.find((entity) => entity.objectId === "a-resident")!;
  const witnesses = [
    ["entering", -100n],
    ["leaving", 0n],
  ] as const;
  let world: EnvironmentWorld = {
    ...base,
    state: createWorldState({
      ...base.state,
      entities: [
        ...base.state.entities,
        ...witnesses.map(([id, x]) => ({
          objectId: id as ObjectId,
          archetypeId: resident.archetypeId,
          spaceId: resident.spaceId,
          pose: { ...resident.pose, coordinates: [fixedPoint(x), fixedPoint(0n)] as const },
        })),
      ],
    }),
  };
  for (const [id, x] of witnesses) {
    const outcome = executeWorldKernel(
      movementInput(
        advanceInput(world, id, 0n),
        "movement.start",
        {
          schemaVersion: 1,
          objectId: id,
          destination: { kind: "pose", pose: { ...resident.pose, coordinates: [x + 200n, 0n] } },
          unitsPerSecond: 100000n,
          observeUntil: 0n,
        },
        id,
      ),
      { mode: "test" },
    );
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    world = { ...world, state: outcome.result.state, schedules: outcome.result.schedules };
  }
  const run = lifeChain({ ...world, random: base.random }, "moving-witnesses", 2n);
  expect(
    run.events
      .filter((event) => event.type === "lifecycle.died")
      .map((event) => [event.simulationTime, event.payload.objectId]),
  ).toEqual([[1n, "a-resident"]]);
  // At 1 ms entering stands at the resident's position, while leaving is 100 units away.
  // Their canonical stored poses remain the starts of their still-active movement segments.
  const perceptions = worldPerceptions(
    world.state,
    run.events.map((kernelEvent, index) => ({
      eventId: `moving-witnesses:${index}`,
      commandId: "moving-witnesses",
      kernelEvent,
    })),
    {
      policyVersion: "moving-witnesses@1",
      actors: ["a-resident", "entering", "leaving"],
      modality: "sight",
      modalities: {},
      policy: {
        version: 3,
        modalities: [{ modality: "sight", range: 10 }],
        access: [],
        attention: [],
        occlusions: [],
        subscribers: [],
        viewers: [],
      },
    },
  );
  expect(
    perceptions
      .filter(
        ({ draft }) =>
          draft.type === "PerceptionRecorded" && draft.payload.sourceEventType === "lifecycle.died",
      )
      .map(({ draft }) => [draft.actorId, draft.simulationTime, draft.payload.perceived]),
  ).toEqual([
    [
      "entering",
      1n,
      {
        simulationTime: 1,
        spaceId: resident.spaceId,
        regionIds: [],
        actorId: "a-resident",
        targetId: "a-resident",
      },
    ],
  ]);
});
