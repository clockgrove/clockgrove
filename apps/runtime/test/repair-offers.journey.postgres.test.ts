// test-tier: 1
// test-seconds: 16
// test-claim: Live damage and a floor cover give the same playable choices in words and ready acts.
// test-reason: The guest menus and referee bind operands against successive persisted world revisions.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";

const hammer = "beacon.hammer";
const axe = "beacon.axe-01";
const desk = "beacon.desk";
const chair = "beacon.chair";
const tools = { toolId: hammer, targetId: desk };
const mend = { kind: "mend", ...tools };
const pry = { kind: "force", target: "north", toolId: hammer };
const words = "Mend the desk with the hammer using the chair.";

it("offers a marked desk, then a cracked repair, until the wood runs out", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("repairs", true, undefined, {
    time: "play",
    policy: { livingOnly: true },
    refereeScript: { [words]: act("mend", tools, { first: "1" }) },
    facts: [
      { subject: axe, fact: "mass", value: 500 },
      { subject: axe, fact: "material", value: "wood" },
      { subject: chair, fact: "mass", value: 5000 },
      { subject: chair, fact: "material", value: "oak" },
      { subject: desk, fact: "mass", value: 5000 },
      { subject: desk, fact: "material", value: "wood" },
      { subject: hammer, fact: "mass", value: 1000 },
      { subject: hammer, fact: "material", value: "iron" },
      { subject: "visitor", fact: "mends", value: ["wood"] },
    ],
  });
  const { token } = (await call("play_start")).value;
  const play = async (action: object) => {
    const { value } = await call("play_act", { token, action });
    expect(value.outcome, JSON.stringify([action, value.outcome])).toMatchObject({
      status: "committed",
    });
    return value.may;
  };
  const held = await play({ kind: "carry", act: "pickup", thingId: hammer });
  expect(held.inputs).not.toContainEqual({ kind: "mend" });
  const marked = await play({ kind: "use", use: "strike", ...tools });
  const patch = { ...mend, materialId: axe };
  expect(marked.act).toContainEqual(patch);
  expect(marked.act).not.toContainEqual({ ...mend, materialId: hammer });
  expect((await play(patch)).inputs).not.toContainEqual({ kind: "mend" });
  const hit = { kind: "hit", ...tools };
  const cracked = await play(hit);
  expect(cracked.act).toContainEqual({ ...mend, materialId: chair });
  const { structured } = await call("shared_attempt", { token, text: words });
  expect(structured).toMatchObject({ outcome: { status: "committed", ruling: { changed: true } } });
  const bare = await play(hit);
  expect(bare.inputs).not.toContainEqual({ kind: "mend" });
  expect(bare.act).not.toContainEqual(expect.objectContaining({ kind: "mend" }));
});

it("offers the covered way only with the held pry tool until the cover lifts", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("floor", true, undefined, {
    time: "play",
    policy: ({ spaces, entities }) => ({
      livingOnly: true,
      entities: entities.map((item) =>
        item.id === hammer ? { ...item, toolUses: ["pry"] } : item,
      ),
      spaces: spaces.map((room) =>
        room.id === "beacon.hall"
          ? {
              ...room,
              exits: room.exits.map((exit) =>
                exit.name === "north" ? { ...exit, way: { covers: [axe] } } : exit,
              ),
            }
          : room,
      ),
    }),
    facts: [
      { subject: axe, fact: "mass", value: 500 },
      { subject: axe, fact: "material", value: "wood" },
    ],
  });
  const { token } = (await call("play_start")).value;
  const force = expect.objectContaining({ kind: "force", target: "north" });
  expect((await call("play_look", { token })).value.may.act).not.toContainEqual(force);
  const held = (
    await call("play_act", { token, action: { kind: "carry", act: "pickup", thingId: hammer } })
  ).value;
  expect(held.may.act).toContainEqual(pry);
  expect(held.may.act).not.toContainEqual({ kind: "force", target: "north" });
  const lifted = (await call("play_act", { token, action: pry })).value;
  expect(lifted.outcome).toMatchObject({ status: "committed", fastening: "forced" });
  expect(lifted.may.act).not.toContainEqual(force);
  expect(lifted.may.act).toContainEqual({ kind: "go", exit: "north" });
});
