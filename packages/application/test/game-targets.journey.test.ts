// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: Both bearers score the actual lift, crossing and drop, and a point for the group is its earner's. Directed acts score only against the resolved object or passage.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { living, PLAYERS } from "./living-lighthouse.js";

const hall = "beacon.hall";
const hammer = decodeOpaqueId("beacon.hammer", "ObjectId");
const chest = "beacon.chest";
const point = (id: string, when: object) => ({ id, when, worth: 1 });
const acted = (act: string, thing: string, id = act) => point(id, { is: "acted", act, thing });
const games = (...points: object[]) => [
  {
    id: "work",
    name: "Work",
    about: "Do the work.",
    space: hall,
    players: { min: 1, max: 3 },
    start: { on: "world" },
    score: { name: "Points", points },
    endings: [
      {
        id: "top",
        name: "Top",
        how: "Climb.",
        says: "Done.",
        result: "win",
        when: { is: "player-in", space: "beacon.tower" },
      },
    ],
  },
];

it("scores a joint lift and set-down for exactly its bearers in their room", async () => {
  const world = await living(
    (policy) => ({
      ...policy,
      carrying: true,
      standingSounds: [
        {
          id: "bell",
          spaceId: "beacon.gallery",
          radius: 0,
          description: "A bell.",
          stopped: "Quiet.",
          returned: "Ringing.",
        },
      ],
      games: games(
        acted("lift", hammer),
        point("heard", { is: "sensed", sound: "bell" }),
        point("away", { is: "dropped", thing: hammer, space: hall }),
        point("down", { is: "dropped", thing: hammer, space: "beacon.gallery" }),
        { ...acted("drop", hammer), repeat: true },
        point("crossed", { is: "acted", act: "move" }),
        {
          ...point("first", {
            is: "all",
            of: [
              { is: "player-in", space: "beacon.gallery" },
              { is: "player-holds", thing: "beacon.axe-01" },
            ],
          }),
          group: true,
        },
      ),
    }),
    [
      { subject: hammer, fact: "mass", value: 1800, status: "confirmed" },
      { subject: hammer, fact: "people", value: 2, status: "confirmed" },
    ],
    {},
    undefined,
    undefined,
    false,
    true,
  );
  for (const who of ["ada", "bo", "cal"] as const) await world.join(who);
  const scores = () => world.state().games!.open[0]!.players.map((p) => p.score);
  await world.play(["ada", { kind: "lift", objectId: hammer, personId: PLAYERS.bo }]);
  expect(scores()).toEqual([0, 0, 0]);
  await world.play([
    "bo",
    { kind: "accept", help: "lift", objectId: hammer, personId: PLAYERS.ada },
  ]);
  expect(scores()).toEqual([1, 1, 0]);
  const held = (kind: string) =>
    world.act("bo", "visitor.mobility", { action: { kind, objectId: "beacon.axe-01" } });
  expect((await held("pickup")).refusal).toBeUndefined();
  await world.act("ada", "visitor.move", { exit: "north" });
  // Bo was carried over the way with the axe, so the point for the group is Bo's.
  expect(scores()).toEqual([3, 4, 0]);
  await world.play(["bo", { kind: "let-go" }]);
  expect(scores()).toEqual([5, 6, 0]);
  expect(world.state().games!.open[0]!.players.map((player) => player.awarded)).toEqual([
    ["lift", "heard", "crossed", "down", "drop"],
    ["lift", "heard", "crossed", "first", "down", "drop"],
    [],
  ]);
});

it("scores the resolved targets of tools, locks, bars, braces, writing and playback", async () => {
  const item = "12345678-1234-1234-1234-123456789abc";
  const tape = "brought.ae1908d5eef6b8c28eabe4fa8de4651e";
  const chair = "beacon.chair";
  const world = await living(
    (policy) => ({
      ...policy,
      bringing: {
        level: "words",
        recording: { becomes: "a cassette", needsPlayer: false, perVisitor: 3, worldTotal: 9 },
      },
      entities: policy.entities.map((e) => (e.id === hammer ? { ...e, toolUses: ["pry"] } : e)),
      fastenings: [
        { id: "lid", kind: "latch", on: { entityId: chest }, withstands: 1 },
        { id: "gate", kind: "latch", on: { spaceId: hall, exit: "north" }, withstands: 1 },
      ],
      games: games(
        acted("examine", chest),
        acted("unfasten", chest),
        acted("fasten", chest),
        acted("force", chest),
        acted("pry", "north"),
        acted("force", "north", "gate"),
        acted("brace", "north"),
        acted("bar", chest),
        acted("bar", chair, "wrong"),
        acted("write", tape),
        acted("play", tape),
      ),
    }),
    [
      { subject: chair, fact: "material", status: "confirmed", value: "oak" },
      { subject: chair, fact: "size", status: "confirmed", value: "armful" },
    ],
    {},
    undefined,
    undefined,
    false,
    true,
  );
  await world.join("ada");
  const act = async (name: string, payload: object) => {
    const result = await world.act("ada", "visitor." + name, payload);
    expect(result.refusal, name).toBeUndefined();
  };
  const target = "Chest";
  for (const kind of ["examine", "unfasten", "fasten", "force"]) await act(kind, { target });
  await act("mobility", { action: { kind: "pickup", objectId: hammer } });
  await act("force", { target: "north", toolId: hammer });
  await act("brace", { objectId: hammer, exit: "north" });
  await act("bar", { objectId: chair, targetId: target });
  const brought = await world.act("ada", "visitor.bring", { item }, undefined, undefined, {
    item,
    kind: "sound",
    wordsSha256: "a".repeat(64),
  });
  expect(brought.refusal).toBeUndefined();
  await act("write", { target: tape, writing: "a".repeat(64) });
  await act("play", { target: tape });
  expect(world.state().games!.open[0]!.players[0]!.awarded).toEqual([
    "examine",
    "unfasten",
    "fasten",
    "force",
    "pry",
    "gate",
    "brace",
    "bar",
    "write",
    "play",
  ]);
});
