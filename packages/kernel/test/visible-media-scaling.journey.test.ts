// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 5
// test-claim: Listing visible media grows no faster than the number of items, at 1,000, 10,000 and
//   100,000 in one room and over 1,000 rooms
import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  countListingSteps,
  type MobilityState,
  type VisitorMap,
  visibleVisitorMedia,
} from "../src/index.js";
import { mover } from "./spatial.scenario.js";

const ada = "ada" as WorldPersonaId;
const label = (id: string) => ({ id, name: id, description: id });
const photo = { kind: "photograph", description: "A face." } as const;
const tape = { kind: "recording", transcript: "Hello." } as const;

/** n media in `rooms` rooms: every tenth in its room's closed chest, half discoverable, half of those discovered. */
function world(n: number, rooms: number) {
  const room = (r: number) => `r${r}` as SpaceId;
  const spaces = Array.from({ length: rooms }, (_, r) => ({ ...label(room(r)), exits: [] }));
  const entities: VisitorMap["entities"][number][] = [];
  const placed = [];
  const discoveries = [];
  for (let r = 0; r < rooms; r++) {
    entities.push(label(`chest${r}`));
    placed.push(mover(`chest${r}`, [0n, 0n], { spaceId: room(r), archetypeId: "fixture.chest@1" }));
  }
  for (let i = 0; i < n; i++) {
    const id = `m${i}`;
    entities.push({
      ...label(id),
      media: i % 2 ? tape : photo,
      ...(i % 4 < 2 && { discoverBy: "listen" }),
    });
    if (i % 4 === 0)
      discoveries.push({ kind: "discovered", personaId: ada, objectId: id as ObjectId } as const);
    const r = Math.floor((i * rooms) / n);
    const hidden = i % 10 === 9 && {
      containment: { kind: "object", capacity: n, containerId: `chest${r}` as ObjectId } as const,
    };
    placed.push(mover(id, [0n, 0n], { spaceId: room(r), ...hidden }));
  }
  const policy = {
    entrySpaceId: room(0),
    spaces,
    entities,
    mobility: {
      bindings: [],
      acceptsGifts: [],
      archetypes: [
        { id: "fixture.object", mobility: "world", container: { open: true } },
        { id: "fixture.chest", mobility: "world", container: { open: false } },
      ],
    },
  } as unknown as VisitorMap;
  const current: MobilityState = {
    state: { entities: placed } as unknown as WorldState,
    possessions: [],
  };
  return { policy, current, discoveries };
}

const sizes = [1_000, 10_000, 100_000];
const STEPS: Record<string, { visited: number; lookups: number }[]> = {
  "one room": [
    { visited: 4_157, lookups: 13_823 },
    { visited: 41_507, lookups: 138_023 },
    { visited: 415_007, lookups: 1_380_023 },
  ],
  "1,000 rooms, world": [
    { visited: 10_152, lookups: 25_809 },
    { visited: 47_502, lookups: 150_009 },
    { visited: 421_002, lookups: 1_392_009 },
  ],
  "1,000 rooms, one room": [
    { visited: 5_250, lookups: 5_766 },
    { visited: 36_512, lookups: 74_587 },
    { visited: 329_093, lookups: 682_721 },
  ],
};
const layouts = [
  ["one room", 1, "r0"],
  ["1,000 rooms, world", 1_000, "world"],
  ["1,000 rooms, one room", 1_000, "r0"],
] as const;

it("lists visible media in steps that grow with the number of items", () => {
  for (const [layout, rooms, scope] of layouts) {
    const counted = sizes.map((n) => {
      const { policy, current, discoveries } = world(n, rooms);
      // A fresh policy and fresh senses each call, so the pack index and the discovered lookup
      // are rebuilt and counted too.
      const list = () =>
        visibleVisitorMedia(
          { ...policy, entities: [...policy.entities], spaces: [...policy.spaces] },
          current,
          { personaId: ada, senses: { burning: [], discoveries: [...discoveries], crossings: [] } },
          scope === "world" ? "world" : { room: scope as SpaceId },
        );
      const { result, steps } = countListingSteps(list);
      const shown = Array.from({ length: scope === "world" ? n : n / rooms }, (_, i) => i).filter(
        (i) => i % 10 !== 9,
      );
      expect(result.map((m) => `${m.objectId}:${m.noticed}`)).toEqual(
        shown.map((i) => `m${i}:${i % 4 !== 1}`),
      );
      // Measured for the pull request's report only: the clock is no measure of growth.
      const times = Array.from({ length: 5 }, () => {
        const start = performance.now();
        list();
        return performance.now() - start;
      });
      console.log(
        `${layout}, ${n} items: ${JSON.stringify(steps)}, ${Math.min(...times).toFixed(2)} ms`,
      );
      return steps;
    });
    // The exact steps at 1,000, 10,000 and 100,000 items: ten times the items, ten times the
    // steps, and never more than a fixed number per item and per room.
    expect(counted, layout).toEqual(STEPS[layout]);
    counted.forEach(({ visited, lookups }, s) =>
      expect(visited + lookups).toBeLessThanOrEqual(18 * (sizes[s]! + rooms)),
    );
  }
});
