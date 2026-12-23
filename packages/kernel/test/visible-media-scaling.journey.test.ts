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
// The fastest round is the least disturbed by other work on the machine.
const fastest = (xs: number[]) => Math.min(...xs);
const layouts = [
  ["one room", 1, "r0"],
  ["1,000 rooms, world", 1_000, "world"],
  ["1,000 rooms, one room", 1_000, "r0"],
] as const;

/** A pass that is linear by construction: one map entry written and read back per entity. */
function linearPass(count: number) {
  const ids = Array.from({ length: count }, (_, i) => `e${i}`);
  return () => {
    const byId = new Map<string, { id: string }>();
    for (const id of ids) byId.set(id, { id });
    let found = 0;
    for (const id of ids) if (byId.get(id)) found++;
    return found;
  };
}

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
          scope === "world" ? "world" : { room: scope as SpaceId },
        );
      const shown = Array.from({ length: scope === "world" ? n : n / rooms }, (_, i) => i).filter(
        (i) => i % 10 !== 9,
      );
      expect(list().map((m) => `${m.objectId}:${m.noticed}`)).toEqual(
        shown.map((i) => `m${i}:${i % 4 !== 1}`),
      );
      return list;
    });
    const references = sizes.map((n) => linearPass(n + rooms));
    // Rounds interleave the sizes and the reference, so a busy machine slows each alike. A small
    // size repeats, so each timing spans at least 10,000 items.
    const time = (run: () => unknown, n: number) => {
      const repeats = Math.max(1, 10_000 / n);
      const start = performance.now();
      for (let i = 0; i < repeats; i++) run();
      return (performance.now() - start) / repeats;
    };
    const runs = sizes.map((): number[] => []);
    const refs = sizes.map((): number[] => []);
    for (let round = 0; round < 7; round++)
      sizes.forEach((n, s) => {
        runs[s]!.push(time(lists[s]!, n));
        refs[s]!.push(time(references[s]!, n));
      });
    const [t1, t10, t100] = runs.map(fastest) as [number, number, number];
    const [r1, r10, r100] = refs.map(fastest) as [number, number, number];
    const show = (ts: number[]) => ts.map((t) => t.toFixed(2)).join(" / ");
    console.log(
      `${layout}: ${show([t1, t10, t100])} ms; linear reference ${show([r1, r10, r100])} ms`,
    );
    // Ten times the items: linear is 10×, quadratic 100×. Larger maps outgrow the caches, so a
    // linear pass over them grows by more than 10× too; the reference measures that on this machine.
    // The listing grows no faster than it: within 3× of its growth, where quadratic would be 10×.
    const unit = [t1 / r1, t10 / r10, t100 / r100] as const;
    expect(t10 / t1).toBeLessThanOrEqual(3 * (r10 / r1));
    expect(t100 / t10).toBeLessThanOrEqual(3 * (r100 / r10));
    console.log(`${layout}: ${unit.map((u) => u.toFixed(1)).join(" / ")} reference units`);
  }
});
