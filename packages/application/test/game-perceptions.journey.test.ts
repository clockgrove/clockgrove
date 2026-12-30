// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 4
// test-claim: Living game points follow the listener and the doer, including repeated uses and drops. Packs reject absent subjects.
import { expect, it } from "vitest";
import { hummingCaveSource } from "../../simulator/test/fixtures/humming-cave.js";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import { lighthouseGameSource } from "../../simulator/test/fixtures/private-lighthouse.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { living } from "./living-lighthouse.js";

const lamp = "cave.lantern";
const shelf = "cave.shelf";
const hut = "cave.hut";
const strike = { is: "acted", act: "strike", thing: shelf };
const point = (id: string, when: object) => ({ id, when, worth: 1 });
async function pack(extra: object[] = []) {
  const source = await hummingCaveSource();
  const type = "clockgrove.physics";
  source.manifest.components.push({ type, version: 1 });
  for (const name of ["portable", "shelf"]) {
    const path = `archetypes/${name}.json`;
    const definition = decodeResource(source.resources[path]!, path) as Json;
    const movable = name === "portable";
    definition.components[type] = {
      type,
      version: 1,
      state: {
        movable,
        mass: movable ? 500 : 30000,
        material: movable ? "steel" : "wood",
        breakable: false,
        shape: "box",
      },
    };
    source.resources[path] = encodeResource(definition);
    source.manifest.archetypes.find((entry: Json) => entry.path === path).sha256 = await sha256Hex(
      source.resources[path],
    );
  }
  return editVisitorPolicy(source, (policy) => ({
    ...policy,
    entities: policy.entities.map((item) =>
      item.id === lamp
        ? { ...item, toolUses: ["strike"] }
        : item.id === shelf
          ? { ...item, targetUses: ["strike"], visitorUses: ["strike"], discoverBy: "touch" }
          : item,
    ),
    mobility: {
      ...policy.mobility,
      bindings: policy.mobility!.bindings.filter((binding) => binding.scopeId !== lamp),
    },
    standingSounds: [
      { ...policy.standingSounds![0], spaceId: hut, radius: 0, silentWhenBurningIn: [hut] },
    ],
    games: policy.games!.map((game) => ({
      ...game,
      score: {
        name: "Finds",
        points: [
          point("heard", { is: "sensed", sound: "hum" }),
          point("felt", { is: "sensed", thing: shelf }),
          { ...point("lit", { is: "acted", act: "light", thing: lamp }), repeat: true },
          point("quiet", { is: "sound-stopped", sound: "hum" }),
          point("back", { is: "sound-returned", sound: "hum" }),
          point("hit", strike),
          { ...point("again", strike), repeat: true },
          point("miss", { ...strike, thing: lamp }),
          point("away", { is: "dropped", thing: lamp, space: "cave.mouth" }),
          point("down", { is: "dropped", thing: lamp }),
          point("here", { is: "dropped", thing: lamp, space: hut }),
          ...extra,
        ],
      },
      endings: [
        {
          ...game.endings[0],
          others: "loss",
          when: {
            is: "all",
            of: ["heard", "hit", "here"].map((point) => ({ is: "earned", point })),
          },
        },
      ],
    })),
  }));
}

it("scores only the listener or actor and wins with a subset of earned points", async () => {
  const world = await living(await pack(), [], {}, undefined, undefined, false, true);
  await world.join("ada");
  await world.join("bo");
  const players = () => world.state().games!.open[0]!.players;
  const awards = () => players().map((p) => p.awarded);
  const act = async (type: string, payload: object) => {
    const result = await world.act("ada", type, payload);
    expect(result.code, JSON.stringify(result.refusal)).toBeUndefined();
  };
  const sense = (kind: string, target?: string) =>
    act("visitor.sense", { action: { kind, ...(target && { target }) } });
  await sense("listen");
  await sense("touch");
  expect(awards()).toEqual([["heard", "felt"], ["heard"]]);
  await act("visitor.mobility", { action: { kind: "pickup", objectId: lamp } });
  await sense("light", lamp);
  const repeated = await world.act("ada", "visitor.sense", {
    action: { kind: "light", target: lamp },
  });
  expect(repeated.code).toBe("light-unchanged");
  expect(players().map((p) => p.score)).toEqual([4, 1]);
  await sense("extinguish", lamp);
  await sense("light", lamp);
  expect(players().map((p) => p.score)).toEqual([6, 2]);
  await sense("extinguish", lamp);
  expect(awards()).toEqual([
    ["heard", "felt", "lit", "quiet", "back"],
    ["heard", "back"],
  ]);
  const hit = () =>
    act("visitor.use", { use: "strike", toolId: lamp, targetId: "visitor-object-2" });
  await hit();
  const target = () => world.state().entities.find((item) => item.objectId === shelf)!.useCondition;
  const before = target();
  await hit();
  expect(target()).toEqual(before);
  expect(awards()[0]).toEqual(["heard", "felt", "lit", "quiet", "back", "hit", "again"]);
  expect(players().map((p) => p.score)).toEqual([9, 2]);
  await act("visitor.mobility", { action: { kind: "drop", objectId: lamp } });
  expect(world.state().games!.ended[0]!.players).toMatchObject([
    { score: 11, result: "win" },
    { score: 2, result: "loss" },
  ]);
});

it("rejects unknown sound, thing, space and point names in a living pack", async () => {
  for (const [when, field] of [
    [{ is: "sound-stopped", sound: "missing" }, "sound"],
    [{ is: "sensed", sound: "missing" }, "sound"],
    [{ ...strike, thing: "missing" }, "thing"],
    [{ is: "dropped", thing: lamp, space: "missing" }, "space"],
    [{ is: "earned", point: "missing" }, "point"],
  ] as const)
    await expect(pack([point("bad", when)])).rejects.toThrow(`when.${field}`);
});

it("scores a shove against the character named by the recorded use", async () => {
  const thing = "beacon.pilot";
  const source = await editVisitorPolicy(await lighthouseGameSource("gallery"), (policy) => ({
    ...policy,
    games: policy.games!.map((game) => ({
      ...game,
      score: { name: "Points", points: [point("push", { is: "acted", act: "shove", thing })] },
    })),
  }));
  const world = await living(source, [], {}, undefined, undefined, false, true);
  await world.join("ada");
  await world.act("ada", "visitor.move", { exit: "north" });
  const pushed = await world.act("ada", "visitor.shove", { characterId: thing });
  expect(pushed.code, JSON.stringify(pushed.refusal)).toBeUndefined();
  expect(world.state().games!.ended[0]?.players).toMatchObject([{ score: 1, result: "win" }]);
});

it("scores plain sight and arrival hearing, and a fresh examination of a previously found thing", async () => {
  const world = await living(
    await pack([point("seen", { is: "sensed", thing: lamp })]),
    [],
    {},
    undefined,
    undefined,
    false,
    true,
  );
  await world.join("ada");
  expect(world.state().games!.open[0]!.players[0]!.awarded).toEqual(["heard", "seen"]);
  const start = await editVisitorPolicy(
    await pack([point("seen", { is: "sensed", thing: lamp })]),
    (policy) => ({
      ...policy,
      games: policy.games!.map((game) => ({ ...game, start: { on: "players" } })),
    }),
  );
  const later = await living(start, [], {}, undefined, undefined, false, true);
  await later.join("ada");
  const play = async (type: string, payload: object) =>
    expect((await later.act("ada", type, payload)).refusal).toBeUndefined();
  await play("visitor.sense", { action: { kind: "touch" } });
  await play("visitor.commons", { action: { kind: "game-start", game: "humming" } });
  const awards = () => later.state().games!.open[0]!.players[0]!.awarded;
  expect(awards()).toEqual([]);
  await play("visitor.examine", { target: lamp });
  expect(awards()).toEqual(["seen"]);
  await play("visitor.sense", { action: { kind: "touch" } });
  expect(awards()).toEqual(["seen", "felt"]);
  await play("visitor.move", { exit: "mouth" });
  expect(awards()).toEqual(["seen", "felt"]);
  await play("visitor.move", { exit: "hut" });
  expect(awards()).toEqual(["seen", "felt", "heard"]);
});

it("rejects impossible acts and subjects inside nested game conditions", async () => {
  for (const [when, field] of [
    [{ is: "acted", act: "invented" }, "act"],
    [{ is: "acted", act: "drop", thing: shelf }, "thing"],
    [{ is: "acted", act: "pickup", thing: shelf }, "thing"],
    [{ is: "acted", act: "give", thing: shelf }, "thing"],
    [{ is: "acted", act: "placeInContainer", thing: shelf }, "thing"],
    [{ is: "acted", act: "removeFromContainer", thing: shelf }, "thing"],
    [{ is: "acted", act: "drop", thing: "cave.stone" }, "thing"],
    [{ is: "acted", act: "give", thing: "cave.stone" }, "thing"],
    [{ is: "acted", act: "fasten", thing: lamp }, "thing"],
    [{ is: "acted", act: "unfasten", thing: lamp }, "thing"],
    [{ is: "acted", act: "force", thing: lamp }, "thing"],
    [{ is: "acted", act: "fasten" }, "act"],
    [{ is: "acted", act: "wait", thing: lamp }, "thing"],
    [{ is: "acted", act: "light", thing: shelf }, "thing"],
    [{ is: "acted", act: "play", thing: shelf }, "thing"],
    [{ is: "acted", act: "brace", thing: lamp }, "thing"],
  ] as const)
    await expect(pack([point("bad", { is: "not", of: when })])).rejects.toThrow("when.of." + field);
});
