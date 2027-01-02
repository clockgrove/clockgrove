// test-tier: 1
// test-seconds: 30
// test-claim: Words and acts distinguish local ways, things and surroundings without revealing unseen targets.
// test-reason: Guest words go through the Worker, referee menu and PostgreSQL command settlement.
import { expect, it, onTestFinished } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

const missing = { kind: "act", act: { kind: "examine" }, answers: { first: "none" } };
const around = { kind: "act", act: { kind: "examine", target: "here" } };

async function visit() {
  const { call } = await (await guestWorlds(onTestFinished))("around", true, undefined, {
    policy: ({ spaces }) => ({
      spaces: spaces.map((room) => (room.id === "beacon.gallery" ? { ...room, dark: true } : room)),
      standingSounds: [
        {
          id: "mice",
          spaceId: "beacon.gallery",
          radius: 0,
          silentWhenBurningIn: ["beacon.gallery"],
          description: "Mice scratch.",
          stopped: "The scratching stops.",
          returned: "The scratching starts.",
        },
      ],
    }),
    refereeScript: {
      "Look around": missing,
      "where am I?": { kind: "none" },
      "what is here?": around,
      "What's here?": missing,
      "What’s here?": { kind: "none" },
      listen: around,
      feel: around,
      "what is on the desk?": { kind: "act", act: { kind: "examine" }, answers: { first: "5" } },
      "look at the axe": missing,
      "look at the harp": { kind: "none" },
    },
  });
  const { token } = (await call("play_join")).value;
  const act = async (args: object) => (await call("play_act", { token, ...args })).value.outcome;
  return {
    ask: (words: string) => act({ words }),
    north: () => act({ action: { kind: "go", exit: "north" } }),
    carry: (actName: string) =>
      act({ action: { kind: "carry", act: actName, thingId: "beacon.axe-01" } }),
  };
}

it("reads the surroundings even when sight fails", async () => {
  const { ask, north } = await visit();
  const enquiries = [
    "Look around",
    "where am I?",
    "what is here?",
    "What's here?",
    "What’s here?",
    "listen",
    "feel",
  ];
  for (const words of enquiries) {
    expect(await ask(words)).toMatchObject({
      status: "committed",
      text: "You look closely at Lighthouse hall. Wet coats hang beside the iron stairs. A blue door opens onto the gallery. There is a way north. There is a way east.",
    });
  }
  await north();
  for (const words of enquiries) {
    expect(await ask(words)).toMatchObject({
      status: "committed",
      text: "You look closely at Darkness. It is too dark to see. Mice scratch.",
    });
  }
});

it("keeps a named thing distinct and gives the same refusal for unseen and absent things", async () => {
  const { ask, north, carry } = await visit();
  expect(await ask("what is on the desk?")).toMatchObject({
    status: "committed",
    examined: { targetId: "beacon.desk", name: "Desk" },
  });
  expect((await carry("pickup")).status).toBe("committed");
  expect((await north()).status).toBe("committed");
  expect((await carry("drop")).status).toBe("committed");
  for (const words of ["look at the axe", "look at the harp"]) {
    expect(await ask(words)).toMatchObject({
      status: "refused",
      code: "no-effect",
      reason: "You cannot look closely at that here.",
    });
  }
});

it("looks along visible ways without describing the far side or a remembered way in darkness", async () => {
  const { call } = await (await guestWorlds(onTestFinished))("ways", true, undefined, {
    policy: ({ spaces, entities }) => ({
      carrying: true,
      entities: entities.map((item) =>
        item.id === "beacon.hammer"
          ? { ...item, toolUses: ["open"], name: "old tool" }
          : item.id === "beacon.glass"
            ? { ...item, visitorUses: ["open"], targetUses: ["open"], name: "new tool" }
            : item,
      ),
      spaces: spaces.map((room) => {
        if (room.id === "beacon.gallery")
          return {
            ...room,
            dark: true,
            exits: [
              ...room.exits,
              { name: "arch", to: "beacon.hall", lit: true },
              {
                name: "window",
                to: "beacon.hall",
                lit: true,
                requires: { entityId: "beacon.glass", state: "opened", reason: "Open the window." },
              },
            ],
          };
        if (room.id !== "beacon.hall") return room;
        return {
          ...room,
          exits: [
            ...room.exits,
            {
              name: "crack",
              to: "beacon.tower",
              description: "Moss lines the rim.",
              showsDestination: true,
            },
            { name: "door", to: "beacon.tower" },
            { name: "old gate", to: "beacon.tower" },
            { name: "new gate", to: "beacon.tower" },
            { name: "chasm", to: "beacon.tower", way: { gapMm: 1000 } },
          ],
        };
      }),
      fastenings: [
        {
          id: "catch",
          kind: "latch",
          on: { spaceId: "beacon.hall", exit: "door" },
          fastened: true,
          withstands: 60,
        },
      ],
    }),
    refereeScript: {
      "look down the crack": missing,
      "look along east": { kind: "none" },
      "look up north": missing,
      "look through the door": missing,
      "look through south": missing,
      "look through the gate": missing,
      "look at the tool": missing,
      "take a closer look": missing,
      "look more carefully": missing,
    },
  });
  const { token } = (await call("play_join")).value;
  const act = async (args: object) => (await call("play_act", { token, ...args })).value.outcome;
  const look = (target: string) => act({ action: { kind: "examine", target, sense: "look" } });
  for (const [words, name, text] of [
    ["look down the crack", "crack", "Moss lines the rim. It is open."],
    ["look along east", "east", "It is open."],
    ["look up north", "north", "It is too dark to see into it."],
    ["look through the door", "door", "It is shut."],
  ] as const) {
    for (const result of [await act({ words }), await look(name)]) {
      expect(result.status).toBe("committed");
      expect(result.examined).toEqual({ targetId: `way:${name}`, name, text, facts: [] });
      expect(result.text).toBe(`You look closely at ${name}. ${text}`);
    }
  }
  for (const words of [
    "look through the gate",
    "look at the tool",
    "take a closer look",
    "look more carefully",
  ]) {
    expect(await act({ words })).toMatchObject({
      status: "refused",
      reason:
        "You could look closely, but your words leave something out. Say it again with the place, person, way or thing they look closely at.",
    });
  }
  expect((await look("chasm")).examined.text).toBe("It is open.");
  for (const action of [
    { kind: "carry", act: "pickup", thingId: "beacon.hammer" },
    { kind: "use", use: "open", toolId: "beacon.hammer", targetId: "beacon.glass" },
    { kind: "go", exit: "north" },
  ])
    expect(await act({ action })).toMatchObject({ status: "committed" });
  for (const target of ["arch", "window", "way:window"])
    expect((await look(target)).examined.text).toBe("It is open.");
  for (const target of ["south", "way:south", "invented"]) {
    expect(await look(target)).toMatchObject({
      status: "refused",
      code: "unknown-target",
      reason: "Try listening or feeling around here.",
    });
  }
  expect(await act({ words: "look through south" })).toMatchObject({
    status: "refused",
    reason: "You cannot look closely at that here.",
  });
});
