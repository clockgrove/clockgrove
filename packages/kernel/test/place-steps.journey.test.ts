// test-tier: 0
// test-seconds: 3
// test-claim: a replayed region entry or weather change, a place that only asks about a resident,
//   and a visitor's use of a thing or a player read nothing of the things elsewhere, at any size
import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  createWorldState,
  reduceWorldEvent,
  type WorldEntity,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  decideVisitorMedia,
  decideVisitorUse,
  emptyVisitorSenses,
  executeWorldKernel,
  indexVisitorMap,
  LiveWorld,
  type MobilityState,
  type VisitorMap,
  worldStateFingerprint,
} from "../src/index.js";
import {
  climber,
  movementInput,
  mover,
  spatialFixture,
  startPayload,
  TREE,
  toPose,
} from "./spatial.scenario.js";
import { scenarioInput, scenarios } from "./weather-needs.scenario.js";

const SIZES = [128, 1_280, 12_800, 50_000] as const;
const farId = (index: number) => `far-${String(index).padStart(5, "0")}`;

/** `state` with `size` copies of `sample` beside its own things. */
const filled = (state: WorldState, sample: WorldEntity, size: number): WorldState =>
  createWorldState({
    ...state,
    entities: [
      ...state.entities,
      ...Array.from({ length: size }, (_, index) => ({
        ...sample,
        objectId: farId(index) as ObjectId,
      })),
    ],
  });

it("replays a walk into another region on the mover's place, whatever is elsewhere", async () => {
  const base = await spatialFixture([climber("climber")]);
  const start = base.partition.state;
  const climb = executeWorldKernel(
    movementInput(base, "movement.start", startPayload("climber", toPose(4000n, 0n, TREE))),
    { mode: "production" },
  );
  if (!climb.ok) throw new Error(climb.error.path);
  const { events } = climb.result;
  expect(events.map((event) => event.type)).toEqual([
    "movement.started",
    "movement.region-entered",
    "movement.region-exited",
    "movement.completed",
  ]);
  for (const size of SIZES) {
    const world = filled(start, mover("far", [0n, 0n], { spaceId: "far" as SpaceId }), size);
    const live = LiveWorld.from(world);
    for (const event of events)
      expect(live.replay(event), event.type).toEqual({
        reads: [
          ["thing", "climber"],
          ["world", "header"],
        ],
        writes: [
          ["thing", "climber"],
          ["world", "header"],
        ],
      });
    expect(live.steps().materialized).toBe(0);
    if (size === SIZES[0])
      expect(live.stateHash).toBe(worldStateFingerprint(events.reduce(reduceWorldEvent, world)));
  }
});

it("reads a resident elsewhere with their shelter, never with what else is under it", async () => {
  const base = await scenarioInput(scenarios.weather);
  const { entities } = base.partition.state;
  const den = entities.find((entity) => entity.objectId === "den-mouth")!;
  const {
    needs: _needs,
    selectedAction: _action,
    ...plain
  } = entities.find((entity) => entity.needs !== undefined)!;
  const start = createWorldState({
    ...base.partition.state,
    entities: entities.map((entity) =>
      entity.needs === undefined ? entity : { ...entity, pose: den.pose, locationId: den.objectId },
    ),
  });
  const set = executeWorldKernel(
    { ...base, partition: { ...base.partition, state: start } },
    { mode: "production" },
  );
  if (!set.ok) throw new Error(set.error.path);
  const rained = set.result.events.find((event) => event.type === "weather.changed")!;
  const dependencies = [
    ["thing", "den-mouth"],
    ["thing", "subject"],
    ["world", "header"],
  ];
  for (const size of SIZES) {
    const crowd = { ...plain, pose: den.pose, locationId: den.objectId } as WorldEntity;
    const live = LiveWorld.from(filled(start, crowd, size));
    // A replayed change of weather, which names no thing.
    const event = {
      ...rained,
      sourceRevision: start.revision,
      revision: start.revision + 1n,
    } as WorldEvent;
    expect(live.replay(event)).toEqual({ reads: dependencies, writes: [["world", "header"]] });
    // The place of an act in another space, which only asks about the resident and a thing there.
    const place = live.place({ spaces: ["elsewhere"], referenced: ["den-mouth"] });
    expect(place.release().reads).toEqual(dependencies);
    // Naming the shelter as the act's own still reads what is under it.
    if (size === SIZES[0])
      expect(live.place({ named: ["den-mouth"] }).release().reads).toHaveLength(size + 3);
    expect(live.steps().materialized).toBe(0);
  }
});

const label = (id: string) => ({ id, name: id, description: id });
const zone = "zone" as SpaceId;
const visitor = { personaId: "ada" as WorldPersonaId, spaceId: zone, senses: emptyVisitorSenses };

/** `items`, with each read of one counted. */
function counted<T extends object>(items: readonly T[]) {
  const seen = { read: 0 };
  const list = new Proxy(items, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/u.test(key)) seen.read += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  return { list, seen };
}

it("opens a box and plays a tape without reading what the pack says of things elsewhere", async () => {
  const physics = {
    movable: true,
    mass: 100,
    material: "oak",
    shape: "box",
    breakable: false,
  } as const;
  const here = ["key", "box", "tape", "deck", "reel", "mute"];
  const { partition } = await spatialFixture(here.map((id) => mover(id, [0n, 0n], { physics })));
  const current: MobilityState = { state: partition.state, possessions: [] };
  const reason = "It is stuck.";
  for (const size of SIZES) {
    const far = Array.from({ length: size }, (_, index) => farId(index));
    const things = counted<VisitorMap["entities"][number]>([
      ...far.map(label),
      { ...label("key"), toolUses: ["open", "strike"] },
      { ...label("box"), targetUses: ["open"], visitorUses: ["open"] },
      { ...label("tape"), media: { kind: "recording", transcript: "Hello.", playerId: "deck" } },
      label("deck"),
      { ...label("reel"), media: { kind: "recording", transcript: "Any.", needsPlayer: true } },
      { ...label("mute"), media: { kind: "recording", transcript: "No.", playerId: farId(0) } },
    ]);
    const rules = counted<NonNullable<VisitorMap["stateConditions"]>[number]>([
      ...far.map((entityId) => ({ entityId, state: "opened" as const, dark: true, reason })),
      { entityId: "box", state: "opened", dark: false, reason: "never shown" },
      { entityId: "box", state: "opened", dark: true, reason },
      { entityId: "box", state: "opened", dark: true, reason: "A later rule." },
    ]);
    const policy = {
      entrySpaceId: zone,
      spaces: [{ ...label(zone), exits: [] }],
      entities: things.list,
      stateConditions: rules.list,
    } as unknown as VisitorMap;
    indexVisitorMap(policy);
    things.seen.read = 0;
    rules.seen.read = 0;
    const pair = { toolId: "key" as ObjectId, targetId: "box" as ObjectId };
    // The box's own rules are all asked, in the pack's order.
    expect(decideVisitorUse(policy, current, visitor, { ...pair, use: "open" })).toEqual({
      ok: false,
      code: "state-condition",
      reason,
    });
    const play = (target: string) => decideVisitorMedia(policy, current, visitor, target);
    expect(play("tape")).toMatchObject({ ok: true, media: { text: "Hello." } });
    expect(play("reel")).toMatchObject({ ok: true, media: { text: "Any." } });
    expect(play("mute")).toMatchObject({ ok: false, code: "no-player" });
    expect([things.seen.read, rules.seen.read]).toEqual([0, 0]);
  }
});
