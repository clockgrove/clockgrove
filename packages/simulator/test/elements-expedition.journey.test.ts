// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: An expedition plays by the element rules by default: rain, sun, fire, pours and a
//   held light act on its things as turns of its own, a fatal one asks first, its light and
//   treasure never burn, and it is won as before
import { expect, it } from "vitest";
import { checkWinnability } from "../cli/winnability.js";
import {
  bucket,
  expeditionSource,
  jug,
  lantern,
  playIn,
  rag,
  seal,
  stone,
  stool,
  words,
} from "./fixtures/played-elements.js";

const light = { kind: "light", target: lantern } as const;
const hold = (targetId: typeof lantern) => ({ kind: "hold", objectId: lantern, targetId }) as const;
const go = (exit: string) => ({ kind: "move", exit }) as const;

const FROM_THE_MOUTH = [
  ["sight", "Firelight flickers through the way to the mouth."],
  ["smell", "Smoke drifts in from the mouth."],
  ["hearing", "You hear a fire crackle beyond the mouth."],
].map(([sense, text], index) => ({
  position: index + 2,
  cause: 1,
  perception: { kind: "fire", sense, text },
}));

it("a held lantern softens wax and fire burns, spreads its cues and goes out in an expedition", async () => {
  const { act, matter, session, world } = await playIn(
    await expeditionSource(
      [
        ["hut", "sky", "sun"],
        ["mouth", "sky", "rain"],
        ["lantern", "material", "pine"],
        ["rag", "material", "linen"],
        ["rag", "mass", 300],
        ["seal", "material", "beeswax"],
        ["stool", "material", "pine"],
        ["stool", "heat", "burning"],
      ],
      { fire: true },
    ),
  );
  expect(words(session.read(), "here")).toEqual(["The sun shines here."]);
  act({ kind: "pickup", objectId: lantern });
  // The rain put out the stool the author set burning at the mouth.
  expect(matter()).toEqual([{ kind: "put-out", objectId: stool, by: "rain" }]);
  const before = session.snapshot().journal;
  expect(session.act(hold(seal)).refusal?.code).toBe("no-effect");
  expect(session.act({ kind: "hold", objectId: rag, targetId: seal }).refusal?.code).toBe(
    "not-carried",
  );
  expect(session.snapshot().journal).toEqual(before);
  act(light);
  const soft = act(hold(seal));
  expect(words(soft, seal)).toEqual(["It feels dry.", "It is hot and has gone soft."]);
  // A hold is a turn: the lantern burned one more of its six.
  expect(soft.lightLeft?.left).toBe(4);
  const lit = act(hold(rag));
  expect(words(lit, rag)[1]).toBe("It is burning.");
  // The stool's fire reached the hut as the game began, and the rag's as it caught.
  const felt = session.perceptions();
  expect(felt.slice(0, 3)).toEqual(FROM_THE_MOUTH);
  expect(felt.slice(3).map(({ perception }) => perception)).toEqual([
    { kind: "fire", sense: "sight", text: "A fire burns here." },
    { kind: "fire", sense: "smell", text: "You smell smoke." },
    { kind: "fire", sense: "hearing", text: "You hear a fire crackle." },
  ]);
  act({ kind: "extinguish", target: lantern });
  // From the mouth the last of the fire in the hut burns out.
  expect(words(act(go("mouth")), lantern)[0]).toBe("It feels damp.");
  expect(matter()).toEqual([{ kind: "burned", objectId: rag, ashGrams: 3, goneGrams: 297 }]);
  expect(words(act(go("hut")), rag)[1]).toBe("It has burned to ash.");
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
  for (let turns = 0; turns < 4; turns++) session.undo();
  expect(words(session.read(), rag)).toEqual(["It feels dry.", "It feels warm."]);
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("pours conserve every measure in an expedition, a fatal one asks first, and it is won as before", async () => {
  const { act, matter, session, world, definition } = await playIn(
    await expeditionSource(
      [
        ["ledge", "water", "deep"],
        ["stone", "material", "pine"],
        ["stone", "capacity", 3],
        ["stone", "holds", "water"],
        ["stone", "amount", 3],
        ["lantern", "capacity", 2],
        ["lantern", "holds", "oil"],
        ["lantern", "amount", 2],
        ["bucket", "capacity", 2],
        ["jug", "material", "clay"],
      ],
      { fire: true },
    ),
  );
  act({ kind: "pickup", objectId: lantern });
  // The lantern's oil is the light the expedition measures: no pour changes it.
  expect(session.act({ kind: "pour", objectId: lantern, into: bucket }).refusal?.code).toBe(
    "sealed",
  );
  // `lightLeft` alone counts it, so no fact tells another amount.
  expect(words(session.read(), lantern)).toEqual([]);
  for (const exit of ["mouth", "seep", "stairs", "ledge", "gallery"]) act(go(exit));
  act(light);
  expect(session.act({ kind: "pickup", objectId: stone }).refusal?.code).toBe("confirm");
  // Another act than the one warned of cancels the warning and asks for itself.
  expect(session.act(hold(stone)).refusal?.code).toBe("confirm");
  act(go("ledge"));
  act(go("gallery"));
  // The treasure is wood and the flame is held to it: it grows hot, and never burns.
  expect(words(act(hold(stone)), stone)[1]).toBe("It is hot to the touch.");
  expect(session.undo().refusal).toBeUndefined();
  act({ kind: "pickup", objectId: stone });
  const pour = { kind: "pour", objectId: stone } as const;
  expect(session.act(pour).refusal?.code).toBe("confirm");
  expect(words(session.read(), stone)).toContain("It holds 3 measures of water.");
  // Wading the ledge with it soaks the wood through.
  expect(words(act(go("ledge")), stone)[0]).toBe("It is soaked through.");
  for (const exit of ["stairs", "seep", "mouth"]) act(go(exit));
  // Poured at the mouth, all of it soaks in there.
  act(pour);
  expect(matter()).toEqual([
    {
      kind: "spilled",
      from: stone,
      onto: "ground",
      spaceId: "cave.mouth",
      substance: "water",
      amount: 3,
      soaked: true,
    },
  ]);
  expect(session.act(pour).refusal?.code).toBe("empty");
  expect(session.act({ kind: "pour", objectId: stone, into: jug }).refusal?.code).toBe(
    "unknown-target",
  );
  expect(act(go("hut")).outcome).toBe("won");
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());

  // The search finds the same wins as with nothing written of any material.
  const { facts: _facts, elementClasses: _classes, ...bare } = definition.policy;
  const { fire: _fire, ...game } = bare.game!;
  const plain = checkWinnability({ ...definition, policy: { ...bare, game } });
  expect(plain.status).toBe("ok");
  expect(checkWinnability(definition)).toEqual(plain);
});

it("a fire already burning when an expedition begins reaches a visitor who stays one exit away", async () => {
  const { act, matter, session, world } = await playIn(
    await expeditionSource(
      [
        ["stool", "material", "pine"],
        ["stool", "heat", "burning"],
      ],
      { fire: true },
    ),
  );
  expect(session.perceptions()).toEqual(FROM_THE_MOUTH);
  for (let turn = 0; turn < 3; turn++) act({ kind: "wait" });
  expect(matter()).toEqual([{ kind: "burned", objectId: stool }]);
  expect(session.perceptions()).toEqual(FROM_THE_MOUTH);
  // Starting over, it burns and is noticed again.
  session.startOver();
  const again = session.perceptions().slice(3);
  expect(again.map(({ perception }) => perception)).toEqual(
    FROM_THE_MOUTH.map(({ perception }) => perception),
  );
  expect(world.replay(session.snapshot().journal)).toEqual(session.snapshot());
});

it("an expedition tells a place's sky and water with nothing sorted in the pack", async () => {
  const { act, session } = await playIn(
    await expeditionSource([
      ["hut", "sky", "rain"],
      ["mouth", "water", "shallow"],
    ]),
  );
  expect(words(session.read(), "here")).toEqual(["Rain falls here."]);
  expect(words(act(go("mouth")), "here")).toEqual(["Shallow water covers the ground here."]);
});
