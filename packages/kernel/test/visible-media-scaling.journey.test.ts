import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { type MobilityState, type VisitorMap, visibleVisitorMedia } from "../src/index.js";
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
const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const layouts = [
  ["one room", 1, "r0"],
  ["1,000 rooms, world", 1_000, "world"],
  ["1,000 rooms, one room", 1_000, "r0"],
] as const;

it("lists visible media in time that grows with the number of items", () => {
  for (const [layout, rooms, scope] of layouts) {
    const lists = sizes.map((n) => {
      const { policy, current, discoveries } = world(n, rooms);
      // Fresh senses each call, so the discovered lookup is rebuilt and timed too.
      const list = () =>
        visibleVisitorMedia(
          policy,
          current,
          { personaId: ada, senses: { burning: [], discoveries, crossings: [] } },
          scope as SpaceId | "world",
        );
      const shown = Array.from({ length: scope === "world" ? n : n / rooms }, (_, i) => i).filter(
        (i) => i % 10 !== 9,
      );
      expect(list().map((m) => `${m.objectId}:${m.noticed}`)).toEqual(
        shown.map((i) => `m${i}:${i % 4 !== 1}`),
      );
      return list;
    });
    // Rounds interleave the sizes, so a busy machine slows each size alike.
    const runs = sizes.map((): number[] => []);
    for (let round = 0; round < 5; round++)
      lists.forEach((list, s) => {
        const start = performance.now();
        list();
        runs[s]!.push(performance.now() - start);
      });
    const [t1, t10, t100] = runs.map(median) as [number, number, number];
    console.log(`${layout}: ${[t1, t10, t100].map((t) => t.toFixed(2)).join(" / ")} ms`);
    // Ten times the items: linear is 10×, quadratic 100×; 50× leaves room for large maps and a busy runner.
    expect(Math.max(t10, 1)).toBeLessThanOrEqual(50 * Math.max(t1, 1));
    expect(t100).toBeLessThanOrEqual(50 * Math.max(t10, 1));
  }
});
