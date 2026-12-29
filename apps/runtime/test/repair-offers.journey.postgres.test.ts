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

it("pries up a cover and mends a marked desk, then a cracked repair, until the wood runs out", async ({
  onTestFinished,
}) => {
  const { call } = await (await guestWorlds(onTestFinished))("repairs", true, undefined, {
    time: "play",
    policy: ({ spaces, entities }) => ({
      livingOnly: true,
      entities: entities.map((item) =>
        item.id === hammer ? { ...item, toolUses: ["strike", "pry"] } : item,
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
    refereeScript: { [words]: act("mend", tools, { first: "1" }) },
    facts: [
      { subject: axe, fact: "mass", value: 500 },
      { subject: axe, fact: "material", value: "wood" },
      { subject: chair, fact: "mass", value: 5000 },
      { subject: chair, fact: "material", value: "oak" },
      { subject: desk, fact: "mass", value: 5000 },
      { subject: desk, fact: "material", value: "wood" },
      { subject: "beacon.glass", fact: "condition", value: "cracked" },
      { subject: "beacon.glass", fact: "mass", value: 200 },
      { subject: "beacon.glass", fact: "material", value: "glass" },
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
    return value;
  };
  const force = expect.objectContaining({ kind: "force", target: "north" });
  expect((await call("play_look", { token })).value.may.act).not.toContainEqual(force);
  const { may: held } = await play({ kind: "carry", act: "pickup", thingId: hammer });
  // The glass is cracked, but the visitor can only mend wood.
  expect(held.act).toContainEqual({ kind: "hit", toolId: hammer, targetId: "beacon.glass" });
  expect.soft(held.inputs).not.toContainEqual({ kind: "mend" });
  expect.soft(held.act).toContainEqual(pry);
  expect(held.act).not.toContainEqual({ kind: "force", target: "north" });
  const lifted = await play(pry);
  expect(lifted.outcome.fastening).toBe("forced");
  expect(lifted.may.act).not.toContainEqual(force);
  expect(lifted.may.act).toContainEqual({ kind: "go", exit: "north" });
  const { may: marked } = await play({ kind: "use", use: "strike", ...tools });
  const patch = { ...mend, materialId: axe };
  expect.soft(marked.act).toContainEqual(patch);
  expect(marked.act).not.toContainEqual({ ...mend, materialId: hammer });
  const warning = (await call("play_act", { token, action: patch })).value.outcome;
  expect(warning).toMatchObject({ status: "refused", code: "confirmation-required" });
  const repaired = await play({ ...patch, confirm: warning.confirm });
  expect.soft(repaired.may.inputs).not.toContainEqual({ kind: "mend" });
  const hit = { kind: "hit", ...tools };
  const { may: cracked } = await play(hit);
  const second = { ...mend, materialId: chair };
  expect.soft(cracked.act).toContainEqual(second);
  const spoken = (await call("shared_attempt", { token, text: words })).value.outcome;
  expect(spoken).toMatchObject({ status: "refused", code: "confirmation-required" });
  // Only the exact repair selected in words can use this confirmation.
  const mended = await play({ ...second, confirm: spoken.confirm });
  expect(mended.may.act).not.toContainEqual(second);
  const { may: bare } = await play(hit);
  expect(bare.inputs).not.toContainEqual({ kind: "mend" });
  expect(bare.act).not.toContainEqual(expect.objectContaining({ kind: "mend" }));
});
