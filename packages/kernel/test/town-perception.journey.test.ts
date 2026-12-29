// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: Sound reaches the full town at long range and reads only nearby and subscribed poses at short range
import { expect, it } from "vitest";
import { perceiveVisitorUse, perceptionPolicyOf } from "../src/index.js";
import { executeWorldKernel } from "../src/world.js";
import { movementInput, mover, spatialFixture, startPayload, toPose } from "./spatial.scenario.js";

it("routes a sound to nearby residents and an explicit distant subscriber without visiting the town", async () => {
  const counts: number[] = [];
  for (const size of [128, 12_800]) {
    const input = await spatialFixture([
      mover("bell", [0n, 0n]),
      mover("near", [-3n, 4n]),
      mover("outside", [4n, 4n]),
      mover("subscriber", [1000n, 0n]),
      ...Array.from({ length: size - 4 }, (_, i) => mover(`distant-${i}`, [BigInt(i + 10), 0n])),
    ]);
    const state = input.partition.state;
    let poses = 0;
    const visited = new Set<string>();
    const entities = Object.freeze(
      state.entities.map((entity) =>
        Object.freeze({
          ...entity,
          get pose() {
            poses++;
            visited.add(entity.objectId);
            return entity.pose;
          },
        }),
      ),
    );
    const policy = perceptionPolicyOf([
      {
        id: "town",
        version: 1,
        value: {
          type: "clockgrove.perception-policy",
          schemaVersion: 1,
          actors: entities.map((e) => e.objectId),
          modality: "sound",
          modalities: {},
          policy: {
            version: 3,
            modalities: [{ modality: "sound", range: 5 }],
            viewers: [],
            attention: [],
            access: [],
            occlusions: [],
            subscribers: [{ observerId: "subscriber" }],
          },
        },
      },
    ])!;
    const ring = (eventId: string, at = { ...state, entities }, audience = policy) =>
      perceiveVisitorUse(
        at,
        { eventId, commandId: "ring", targetId: "bell", spaceId: "zone" },
        audience,
      )
        .filter(({ draft }) => draft.type === "PerceptionRecorded")
        .map(({ draft }) => draft.actorId);
    // Wrapping the canonical list for counting gives it a fresh identity. Build its indexes once.
    ring("first");
    poses = 0;
    visited.clear();
    expect(ring("second")).toEqual(["bell", "near", "subscriber"]);
    counts.push(poses);
    expect([...visited].sort()).toEqual(["bell", "near", "outside", "subscriber"]);
    if (size === 12_800) {
      // The farthest resident stands at (size - 5) + 10.
      const town = {
        ...policy,
        policy: { ...policy.policy, modalities: [{ modality: "sound", range: size + 5 }] },
      };
      const heard = ring("town", state, town);
      expect(heard.length).toBe(size);
      expect(heard).toEqual(state.entities.map(({ objectId }) => objectId).sort());
    }
    if (size === 128) {
      const walked = executeWorldKernel(
        movementInput(input, "movement.start", startPayload("distant-0", toPose(1n, 0n))),
        { mode: "test" },
      );
      if (!walked.ok) throw new Error(walked.error.code);
      // Revisit the immutable source revision, then resume from the arrival.
      for (const revision of [walked.result.state, state, walked.result.state]) {
        expect(ring("again", revision).some((id) => id === "distant-0")).toBe(revision !== state);
      }
    }
  }
  expect(counts[0]).toBeGreaterThan(0);
  expect(counts[1]).toBe(counts[0]);
});
