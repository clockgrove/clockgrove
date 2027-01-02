// test-tier: 1
// test-seconds: 30
// test-claim: A living look carries personal touch finds, standing sounds, an opening examination and a measured lamp into play and painting.
// test-reason: Discovery and turn media cross the installed world, PostgreSQL, Worker and media command.
import { expect, it } from "vitest";
import { sceneText } from "../../../templates/play-view/index.js";
import { facts, hall, hammer, journey } from "./living-play.js";
import { art, recordedFactory } from "./recorded-factory.js";

const standingSounds = [
  {
    id: "mice",
    spaceId: hall,
    radius: 0,
    description: "Mice scratch.",
    stopped: "The scratching stops.",
    returned: "The scratching resumes.",
  },
];

it("remembers a touch find in darkness only for its finder and offers it again", async (ctx) => {
  const axe = "beacon.axe-01";
  const { ada, run, see, act } = await journey(ctx, {
    facts: facts(axe, { material: "iron" }),
    policy: ({ spaces, entities }) => ({
      livingOnly: true,
      spaces: spaces.map((room) => (room.id === hall ? { ...room, dark: true } : room)),
      entities: entities.map((item) =>
        item.id === axe ? { ...item, article: "yon", discoverBy: "touch" } : item,
      ),
      stateConditions: [
        {
          entityId: axe,
          state: "found",
          actions: ["touch", "listen"],
          dark: true,
          reason: "Feel around in the dark.",
        },
      ],
      standingSounds,
    }),
  });
  expect(ada.look.things).toEqual([]);
  await act({ kind: "touch" });
  const again = await see();
  expect(sceneText(again).split("\n")).toContain("Mice scratch.");
  // The hands find the ordinary things of the dark room beside it.
  const ordinary = ["Larder", "Cistern", "Hammer", "Desk", "Chair", "Chest", "Glass"];
  const axes = ({ look }: any) => look.things.filter(({ name }: any) => !ordinary.includes(name));
  expect(again.look.things).toHaveLength(ordinary.length + 1);
  expect(axes(again)).toEqual([
    {
      id: expect.stringMatching(/^visitor-object-/),
      name: "Axe",
      article: "yon",
      description: expect.stringContaining("It is made of iron."),
    },
  ]);
  expect(sceneText(again)).toContain("It is made of iron.");
  expect(JSON.stringify(again.look)).not.toContain("red head");
  const thingId = axes(again)[0].id;
  const pickup = { kind: "carry", act: "pickup", thingId };
  expect(again.may.act).toContainEqual(pickup);
  const other = await run("play_join", { name: "Bo" });
  expect(other.look.things).toEqual([]);
  expect(JSON.stringify(other.may)).not.toContain(thingId);
  const heard = await run("play_act", { token: other.token, action: { kind: "listen" } });
  expect(heard.outcome.found).toEqual([{ id: thingId, name: "Axe", article: "yon" }]);
  expect(heard.look.things).toEqual([]);
  await act(pickup);
  const after = await see();
  expect(after.look.things).toHaveLength(ordinary.length);
  expect(axes(after)).toEqual([]);
});

it("suggests talking before examining and shows the carried light's actual reading beside the painting", async (ctx) => {
  const reading = JSON.stringify({
    light: "illuminated",
    pieces: [
      {
        kind: "place",
        words: "Chart gallery",
      },
      { kind: "way", words: "Lighthouse hall", sample: 1 },
      { kind: "way", words: "up", sample: 0 },
      { kind: "person", words: "Pilot" },
    ],
  });
  const { factory, inputs, results } = recordedFactory({ readings: [art.readings.board, reading] });
  // Paid media can outlive the foreground response.
  const command = factory.mediaCommand;
  let painting: ReturnType<typeof command> | undefined;
  factory.mediaCommand = (...args) => {
    painting = command(...args);
    return painting;
  };
  const { ada, run, act, client } = await journey(ctx, {
    ...factory,
    holdMediaTime: true,
    facts: facts("visitor", { senses: ["sight", "touch"] }),
    stacks: { hammer: ["oil", 3, 8] },
    policy: ({ entities, spaces }) => ({
      standingSounds,
      allowedMedia: ["picture"],
      guestMedia: ["picture"],
      livingOnly: true,
      spaces: spaces.map((room) => (room.id === "beacon.gallery" ? { ...room, dark: true } : room)),
      entities: entities.map((item) =>
        item.id === hammer
          ? { ...item, name: "Lantern", proper: true, light: { flame: true, heat: true } }
          : item,
      ),
    }),
  });
  expect(sceneText(ada)).not.toContain("Mice scratch.");
  const first = ada.look.things[0];
  expect(ada.howTo).toMatch(/^Try talking to Keeper first\./u);
  const action = { kind: "examine", target: first.id };
  expect(ada.may.act).toContainEqual(action);
  expect((await run("play_act", { token: ada.token, action })).outcome.examined.name).toBe(
    first.name,
  );
  await act({ kind: "carry", act: "pickup", thingId: hammer });
  const gauge = { id: hammer, name: "Lantern", proper: true, left: 3, capacity: 8 };
  const dark = await act({ kind: "go", exit: "north" });
  expect(dark.lightLeft).toEqual(gauge);
  await act({ kind: "light", target: hammer });
  const ask = { token: ada.token, turnMedia: "painting", presents: "pictures" };
  const look = await run("play_look", ask);
  expect(look.look.lightLeft).toEqual(gauge);
  expect(sceneText(look)).toContain("Lantern: 3 of 8 left.");
  await painting;
  expect(results[0]).toMatchObject({ painted: true });
  expect(results[0]?.alt).not.toContain("It is day.");
  const kept = await client.callTool({ name: "play_look", arguments: ask });
  expect(inputs).toHaveLength(1);
  expect(kept.content.at(-1)).toMatchObject({
    type: "text",
    text: expect.stringContaining("You carry: Lantern (lit). Lantern: 3 of 8 left."),
    _meta: {
      facts: { carried: ["Lantern (lit)"], lightLeft: { name: "Lantern", left: 3, capacity: 8 } },
    },
  });
});
