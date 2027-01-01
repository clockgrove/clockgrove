// test-tier: 1
// test-seconds: 23
// test-claim: Typed enquiries distinguish the perceived place from a named thing in light and darkness.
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
      "look at the harp": missing,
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
      reason:
        "You could look closely, but your words leave something out. Say it again with the place, person or thing they look closely at.",
    });
  }
});
