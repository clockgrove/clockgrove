// test-tier: 1
// test-seconds: 45
// test-claim: Chosen senses isolate facts and force marks, and laden steps cross one-way passages in either direction.
// test-reason: Multiple visitors play through the served tools and their separate PostgreSQL projections.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

const axe = "beacon.axe-01";
const hall = "beacon.hall";
const gallery = "beacon.gallery";
const examine = (target: string, sense: string) => ({ kind: "examine", target, sense });

it.concurrent("chooses one sense in town and private play without advancing time", async ({
  onTestFinished,
}) => {
  const game = await (await guestWorlds(onTestFinished))("chosen", true, undefined, {
    time: "play",
    policy: {
      standingSounds: [
        {
          id: "wind",
          spaceId: hall,
          radius: 0,
          description: "The shutters rattle",
          stopped: "The shutters stop.",
          returned: "The rattling returns.",
        },
      ],
    },
    facts: [
      { subject: axe, fact: "material", value: "ash" },
      { subject: axe, fact: "writing", value: "A secret message" },
      { subject: hall, fact: "ground", value: "gravel" },
      { subject: hall, fact: "weather", value: "windy" },
      { subject: "visitor", fact: "height", value: "tall" },
      {
        subject: "visitor",
        fact: "senses",
        value: ["sight", "touch", "smell", "hearing", "taste"],
      },
    ],
  });
  const { call } = game;
  for (const town of [true, false]) {
    const a = (await call(town ? "play_join" : "play_start", town ? {} : { entry: "invited" }))
      .value;
    const b = (await call("play_join", town ? {} : { invitation: a.invitation })).value;
    const { token } = a;
    const offered = (await call("play_look", { token })).value.may.act;
    expect(offered).not.toContainEqual(examine(axe, "listen"));
    const read = async (target: string, sense: string) => {
      const action = examine(target, sense);
      expect(offered).toContainEqual(action);
      const { outcome } = (await call("play_act", { token, action })).value;
      expect(outcome.status).toBe("committed");
      if (sense === "listen")
        expect(outcome.text).toBe(
          "You listen. The shutters rattle. Here it is windy. Rain falls here.",
        );
      return outcome.examined;
    };
    const heard = await read("here", "listen");
    expect(heard.text).toBe("The shutters rattle. Here it is windy. Rain falls here.");
    expect(heard.facts).toEqual([
      { fact: "weather", value: "windy", words: "Here it is windy.", senses: ["hearing"] },
      { fact: "sky", value: "rain", words: "Rain falls here.", senses: ["hearing"] },
    ]);
    expect((await read("here", "touch")).text).toBe("The ground here is gravel.");
    for (const sense of ["taste", "smell"])
      expect(await read(axe, sense)).toMatchObject({
        text: "It is made of ash.",
        facts: [{ fact: "material", senses: [sense] }],
      });
    expect((await read(b.personaId, "look")).text).toBe("They are tall.");
    expect(
      (await call("examine", { token, target: b.personaId, sense: "touch" })).value.outcome.examined
        .facts,
    ).toEqual([]);
  }
  expect(
    await journalOf(game).read(
      "SELECT count(distinct simulation_time)::int AS times FROM clockgrove.events WHERE event_type='visitor.examined'",
    ),
  ).toEqual([{ times: 1 }]);
});

it.concurrent("hears laden steps from both ends of one-way passages", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("steps", true, undefined, {
    time: "play",
    policy: ({ spaces }) => ({
      carrying: true,
      spaces: spaces.map(({ denyEntry: _denyEntry, ...room }) => ({
        ...room,
        exits:
          room.id === hall
            ? [...room.exits, { name: "stairs", to: "beacon.tower" }]
            : room.id === gallery
              ? [
                  { name: "south", to: hall },
                  { name: "side", to: "beacon.store" },
                ]
              : room.id === "beacon.store"
                ? []
                : room.exits,
      })),
    }),
    facts: [{ subject: "beacon.hammer", fact: "mass", value: 15000 }],
  });
  const join = async () => (await call("play_join")).value.token;
  const mover = await join(),
    up = await join(),
    east = await join();
  const go = async (token: string, exit: string) =>
    expect((await call("go", { token, exit })).value.outcome.status).toBe("committed");
  await go(up, "stairs");
  await go(east, "east");
  expect(
    (await call("carry", { token: mover, act: "pickup", thingId: "beacon.hammer" })).value.outcome
      .status,
  ).toBe("committed");
  await go(mover, "north");
  for (const token of [up, east])
    expect((await call("scene", { token })).value.perceived).toContain(
      "You hear heavy footsteps nearby.",
    );
});

it.concurrent("finds force marks without learning another visitor's discovery", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("force", true, undefined, {
    time: "play",
    policy: ({ entities }) => ({
      entities: entities.map((item) => (item.id === axe ? { ...item, discoverBy: "touch" } : item)),
      fastenings: [{ id: "catch", kind: "latch", on: { entityId: axe }, withstands: 1 }],
    }),
  });
  const token = (await call("play_join")).value.token;
  const other = (await call("play_join")).value.token;
  const play = async (action: object) => (await call("play_act", { token, action })).value.outcome;
  const target = (await play({ kind: "touch" })).found[0].id;
  expect((await play({ kind: "force", target })).fastening).toBe("forced");
  const read = async (sense: string) =>
    (await call("examine", { token: other, target: "here", sense })).value.outcome.examined;
  expect((await read("look")).text).toBe(
    "Wet coats hang beside the iron stairs. A blue door opens onto the gallery. There is a way north. There is a way east. Rain falls here. There are marks of force on something.",
  );
  expect((await read("touch")).facts).toEqual([
    {
      fact: "force",
      senses: ["touch"],
      value: "broken",
      words: "There are marks of force on something.",
    },
  ]);
  expect((await read("smell")).facts).toEqual([]);
  expect((await play(examine(target, "touch"))).examined.text).toContain(
    "The fastening bears marks of force.",
  );
});
