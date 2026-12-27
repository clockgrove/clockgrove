// test-tier: 0
// test-seconds: 2
// test-claim: Delivering a sound reads the same poses in a room of 128 or 12,800 residents

import { expect, it } from "vitest";
import { perceiveVisitorUse, perceptionPolicyOf } from "../src/index.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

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
    const entities = Object.freeze(
      state.entities.map((entity) =>
        Object.freeze({
          ...entity,
          get pose() {
            poses++;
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
    const ring = (eventId: string) =>
      perceiveVisitorUse(
        { ...state, entities },
        { eventId, commandId: "ring", targetId: "bell", spaceId: "zone" },
        policy,
      )
        .filter(({ draft }) => draft.type === "PerceptionRecorded")
        .map(({ draft }) => draft.actorId);
    // Wrapping the canonical list for counting gives it a fresh identity. Build its indexes once.
    ring("first");
    poses = 0;
    expect(ring("second")).toEqual(["bell", "near", "subscriber"]);
    counts.push(poses);
  }
  expect(counts[0]).toBeGreaterThan(0);
  expect(counts[1]).toBe(counts[0]);
});
